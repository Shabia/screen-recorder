import { $, api, toast, wait } from './api.js';
import { LEVEL_WINDOW, cleanEdit, finalDuration, findPauses, formatTime, isUnedited, keptDuration, subtractRange } from './lib/edits.js';

let rec = null;
let edit = null;
let levels = [];
let quiet = null;
let history = [];
let selection = null;
let dropbox = {};
let session = 0; // changes when another recording is opened, so old work stops
let saving = Promise.resolve();
let working = false;
const video = $('video');
const pct = (t) => `${(t / rec.duration) * 100}%`;

// ---- Changing the edit ----
function change(next, keepHistory = true) {
  const clean = cleanEdit(next, rec.duration);
  if (JSON.stringify(clean) === JSON.stringify(edit)) return;
  if (keepHistory) history.push(edit);
  edit = clean;
  $('result').hidden = true;
  render();
  save();
}
function save() {
  const { id } = rec;
  const value = edit;
  saving = saving.catch(() => {}).then(() => api('PATCH', `recordings/${id}`, { edit: value }));
  saving.catch((err) => toast(`Your edit was not saved. ${err.message}`));
}
const isCut = ([a, b]) => edit.cuts.some(([x, y]) => x <= a + 0.01 && y >= b - 0.01);
const inside = () => quiet.pauses.filter(([a, b]) => b > edit.start && a < edit.end);

function render() {
  const { duration } = rec;
  $('shade-start').style.cssText = `left:0;width:${pct(edit.start)}`;
  $('shade-end').style.cssText = `right:0;width:${pct(duration - edit.end)}`;
  $('kept').style.cssText = `left:${pct(edit.start)};width:${pct(edit.end - edit.start)}`;
  for (const side of ['start', 'end']) {
    const h = $(`handle-${side}`);
    h.style.left = pct(edit[side]);
    h.setAttribute('aria-valuemin', 0);
    h.setAttribute('aria-valuemax', duration.toFixed(1));
    h.setAttribute('aria-valuenow', edit[side].toFixed(1));
    h.setAttribute('aria-valuetext', formatTime(edit[side], true));
  }
  $('cuts').replaceChildren(...edit.cuts.map((cut) => {
    const b = document.createElement('button');
    b.className = 'cut';
    b.style.cssText = `left:${pct(cut[0])};width:${pct(cut[1] - cut[0])}`;
    b.title = 'Cut out. Click to bring it back.';
    b.setAttribute('aria-label', `Bring back the cut at ${formatTime(cut[0], true)}`);
    b.onclick = () => change({ ...edit, cuts: subtractRange(edit.cuts, cut) });
    return b;
  }));
  $('pauses').replaceChildren(...quiet.pauses.map((p) => {
    const b = document.createElement('button');
    const cut = isCut(p);
    b.style.cssText = `left:${pct(p[0])};width:${pct(p[1] - p[0])}`;
    b.setAttribute('aria-pressed', cut);
    b.setAttribute('aria-label', `Pause at ${formatTime(p[0], true)}, ${(p[1] - p[0]).toFixed(1)} seconds`);
    b.title = cut ? 'Pause cut. Click to bring it back.' : 'Pause. Click to cut it.';
    b.onclick = () => change({ ...edit, cuts: cut ? subtractRange(edit.cuts, p) : [...edit.cuts, p] });
    return b;
  }));
  const left = inside().filter((p) => !isCut(p)).length;
  $('cut-pauses').disabled = !left;
  $('cut-pauses').textContent = left ? `Cut ${left} ${left === 1 ? 'pause' : 'pauses'}` : 'No pauses to cut';
  $('tidy').disabled = quiet.speechStart === null || (edit.start >= quiet.speechStart && edit.end <= quiet.speechEnd);
  $('undo').disabled = !history.length;
  $('reset').disabled = isUnedited(edit, duration);
  $('total').textContent = formatTime(duration, true);
  const kept = keptDuration(edit);
const length = finalDuration(edit);
  $('final-length').textContent = isUnedited(edit, duration) ? `Final video: ${formatTime(length)}` : `Final video: ${formatTime(length)}, down from ${formatTime(duration)}`;
  for (const input of document.querySelectorAll('[name=speed]')) {
    input.checked = Number(input.value) === edit.speed;
    input.nextElementSibling.lastElementChild.textContent = formatTime(kept / Number(input.value));
  }
  video.playbackRate = video.defaultPlaybackRate = edit.speed;
  const nothing = kept < 0.05;
  $('youtube').disabled = $('download').disabled = $('dropbox').disabled = working || nothing;
}

function setSelection(range) {
  selection = range && range[1] - range[0] > 0.05 ? range : null;
  $('selection').hidden = !selection;
  $('cut-selection').disabled = !selection;
  if (selection) $('selection').style.cssText = `left:${pct(selection[0])};width:${pct(selection[1] - selection[0])}`;
}
function cutSelection() {
  if (!selection) return;
  const cut = selection;
  setSelection(null);
  change({ ...edit, cuts: [...edit.cuts, cut] });
}
function undo() {
  if (!history.length) return;
  change(history.pop(), false);
}

function drawWave() {
  const canvas = $('canvas');
  const box = $('wave').getBoundingClientRect();
  if (!box.width) return;
  canvas.width = Math.min(16000, Math.round(box.width * devicePixelRatio));
  canvas.height = Math.round(box.height * devicePixelRatio);
  const ctx = canvas.getContext('2d');
  const bar = 3 * devicePixelRatio;
  const bars = Math.floor(canvas.width / bar);
  const total = rec.duration / LEVEL_WINDOW;
  ctx.fillStyle = '#6d8aa0';
  for (let i = 0; i < bars; i++) {
    let peak = -90;
    for (let j = Math.floor((i / bars) * total); j <= ((i + 1) / bars) * total && j < levels.length; j++) peak = Math.max(peak, levels[j]);
    const h = Math.max(2, Math.min(1, Math.max(0, (peak + 60) / 52)) ** 1.3 * canvas.height * 0.78);
    ctx.fillRect(i * bar, (canvas.height - h) / 2, bar * 0.62, h);
  }
}

// ---- Playing, skipping whatever is cut ----
function follow() {
  if (!rec) return;
  let t = video.currentTime;
  if (!video.paused && !video.seeking) {
    const cut = edit.cuts.find(([a, b]) => t >= a - 0.01 && t < b - 0.02);
    if (cut) { t = cut[1]; video.currentTime = Math.min(t, rec.duration); }
    if (t >= edit.end - 0.01) { video.pause(); video.currentTime = edit.end; }
  }
  $('now').textContent = formatTime(video.currentTime, true);
  $('playhead').style.left = pct(Math.min(video.currentTime, rec.duration));
  requestAnimationFrame(follow);
}
function togglePlay() {
  if (!video.paused) return video.pause();
  if (video.currentTime >= edit.end - 0.05 || video.currentTime < edit.start) video.currentTime = edit.start;
  video.play().catch(() => {});
}

// ---- Export and share ----
async function runJob(path) {
  const mine = session;
  const { id } = rec;
  if (working) return null;
  working = true;
  render();
  $('result').hidden = true;
  $('job').hidden = false;
  $('job-text').textContent = 'Preparing your video';
  $('job-bar').removeAttribute('value');
  try {
    await saving;
    let job = await api('POST', `recordings/${id}/${path}`);
    while (job?.state === 'running') {
      await wait(400);
      if (mine !== session) return null;
      ({ job } = await api('GET', `recordings/${id}`));
      if (job?.step) $('job-text').textContent = `${job.step}, ${Math.round(job.progress * 100)}%`;
      if (job) $('job-bar').value = job.progress;
    }
    if (job?.state !== 'done') throw new Error(job?.error ?? 'That did not finish. Try again.');
    return job;
  } catch (err) {
    if (mine === session) toast(err.message);
    return null;
  } finally {
    working = false;
    if (mine === session) { $('job').hidden = true; render(); }
  }
}
async function download() {
  const { id } = rec;
  if (!(await runJob('export'))) return;
  const a = document.createElement('a');
  a.href = `/api/recordings/${id}/download`;
  a.download = '';
  a.click();
  toast('Your video is in your Downloads folder.');
}
/**
 * Uploads go through YouTube's own page on purpose: YouTube locks videos sent by
 * personal apps as private, so those could never be shared.
 */
async function shareOnYouTube() {
  const long = finalDuration(edit) > 15 * 60;
  const job = await runJob('youtube');
  if (!job) return;
  const box = $('result');
  const steps = document.createElement('ol');
  const step = (...parts) => { const li = document.createElement('li'); li.append(...parts); steps.append(li); };
  const link = (href, text) => Object.assign(document.createElement('a'), { href, textContent: text, target: '_blank', rel: 'noreferrer' });
  const open = link('https://www.youtube.com/upload', 'Open YouTube');
  open.className = 'btn primary';
  if (long) step('This video is over 15 minutes, so YouTube needs your phone number once. ', link('https://www.youtube.com/verify', 'Verify it here'), ' first.');
  step(`Open YouTube, then drag in “${job.result.savedAs}” from the Finder window.`);
  step('Under Visibility, choose Unlisted. Only people with the link can watch.');
  step('Copy the video link and share it. The sharpest version can take a while to appear.');
  box.replaceChildren(open, steps);
  box.hidden = false;
}
async function sendToDropbox() {
  if (!dropbox.connected && !dropbox.folder) return $('dropbox-dialog').showModal();
  const job = await runJob('dropbox');
  if (!job) return;
  const box = $('result');
  box.hidden = false;
  const p = document.createElement('p');
  if (!job.result.link) {
    p.textContent = `Copied to Dropbox as “${job.result.savedAs}”, in the Screen Recordings folder. In Finder, right-click it and choose Copy Dropbox link to share it. Dropbox may take a while to finish uploading.`;
    return box.replaceChildren(p);
  }
  const link = document.createElement('a');
  Object.assign(link, { href: job.result.link, textContent: job.result.link, target: '_blank', rel: 'noreferrer' });
  const copy = document.createElement('button');
  copy.className = 'btn';
  copy.textContent = 'Copy link';
  const put = async () => { await navigator.clipboard.writeText(job.result.link); p.textContent = 'Uploaded. The link is copied, ready to paste.'; };
  copy.onclick = () => put().catch(() => toast('Chrome could not copy the link. Select it and copy it yourself.'));
  p.textContent = 'Uploaded. Anyone with this link can watch it.';
  box.replaceChildren(p, link, copy);
  put().catch(() => {});
}

function showDropbox() {
  $('dropbox').textContent = dropbox.connected ? 'Upload and copy link' : 'Save to Dropbox';
  $('dropbox-status').textContent = dropbox.connected
    ? 'Your account is connected. Each upload gives you a link to share.'
    : dropbox.folder ? 'Videos are copied to the Dropbox folder on this Mac. You then copy the link from Finder.' : 'Dropbox is not set up on this Mac yet.';
  $('dropbox-setup').hidden = dropbox.connected;
  $('dropbox-disconnect').hidden = !dropbox.connected;
}
export function setDropbox(value) { dropbox = value; showDropbox(); }

// ---- Opening a recording ----
export async function open(id) {
  const mine = ++session;
  history = [];
  $('editor').hidden = $('result').hidden = $('job').hidden = $('recover').hidden = true;
  $('processing').hidden = false;
  $('processing-bar').hidden = false;
  $('processing-bar').removeAttribute('value');
  $('processing-text').textContent = 'Opening';
  $('title').value = '';
  let next;
  for (;;) {
    next = await api('GET', `recordings/${id}`);
    if (mine !== session) return;
    if (document.activeElement !== $('title')) $('title').value = next.title;
    rec = next;
    if (next.status !== 'processing') break;
    $('processing-text').textContent = 'Saving your recording';
    if (next.job?.progress) $('processing-bar').value = next.job.progress;
    await wait(400);
  }
  if (next.status !== 'ready') {
    $('processing-bar').hidden = true;
    $('processing-text').textContent = next.nextChunk ? 'This recording was interrupted before it was finished. What was recorded up to then is still here.' : 'This recording stopped before anything was saved.';
    $('recover').hidden = !next.nextChunk;
    $('recover').onclick = async () => {
      try { await api('POST', `recordings/${id}/finish`, {}); open(id); } catch (err) { toast(err.message); }
    };
    return;
  }
  levels = await api('GET', `recordings/${id}/levels`);
  if (mine !== session) return;
  edit = cleanEdit(rec.edit, rec.duration);
  quiet = findPauses(levels);
  $('trim-hint').textContent = !quiet.pauses.length
    ? 'Drag the yellow ends to trim. Drag across the middle to select a part, then cut it.'
    : 'Drag the yellow ends to trim. Drag across the middle to select a part, then cut it. The boxes underneath are pauses; click one to cut it.';
  video.src = `/api/recordings/${id}/video`;
  $('processing').hidden = true;
  $('editor').hidden = false;
  $('zoom').value = 0;
  $('timeline').style.width = '100%';
  setSelection(null);
  render();
  drawWave();
  requestAnimationFrame(follow);
}
export function close() {
  session++;
  rec = null;
  video.pause();
  video.removeAttribute('src');
  video.load();
}

export function setup() {
  $('play').onclick = video.onclick = togglePlay;
  video.onplay = () => { $('play').textContent = 'Pause'; };
  video.onpause = () => { $('play').textContent = 'Play'; };
  $('tidy').onclick = () => { change({ ...edit, start: Math.max(edit.start, quiet.speechStart), end: Math.min(edit.end, quiet.speechEnd) }); video.currentTime = edit.start; };
  $('cut-pauses').onclick = () => change({ ...edit, cuts: [...edit.cuts, ...inside()] });
  $('cut-selection').onclick = cutSelection;
  $('undo').onclick = undo;
  $('speed').onchange = (e) => change({ ...edit, speed: Number(e.target.value) });
  $('reset').onclick = () => change({});
  $('download').onclick = download;
  $('dropbox').onclick = sendToDropbox;
  $('youtube').onclick = shareOnYouTube;
  $('title').onchange = async (e) => {
    const title = e.target.value.trim();
    if (!title) { e.target.value = rec.title; return; }
    try { await api('PATCH', `recordings/${rec.id}`, { title }); if (rec) rec.title = title; } catch (err) { toast(err.message); }
  };
  $('title').onkeydown = (e) => { if (e.key === 'Enter') e.target.blur(); };
  $('delete').onclick = async () => {
    if (!confirm(`Move “${rec.title}” to the Trash?`)) return;
    try { await api('DELETE', `recordings/${rec.id}`); location.hash = '#/'; } catch (err) { toast(err.message); }
  };
  $('zoom').oninput = (e) => {
    const s = $('scroller');
    const at = video.currentTime / rec.duration;
    $('timeline').style.width = `${2 ** Number(e.target.value) * 100}%`;
    s.scrollLeft = at * $('timeline').clientWidth - s.clientWidth / 2;
    drawWave();
  };
  addEventListener('resize', () => { if (rec && !$('editor').hidden) drawWave(); });

  const timeAt = (e) => {
    const box = $('wave').getBoundingClientRect();
    return Math.min(1, Math.max(0, (e.clientX - box.left) / box.width)) * rec.duration;
  };
  for (const side of ['start', 'end']) {
    const h = $(`handle-${side}`);
    const move = (t, first) => {
      const next = { ...edit, [side]: side === 'start' ? Math.min(t, edit.end - 0.1) : Math.max(t, edit.start + 0.1) };
      change(next, first);
      video.currentTime = edit[side];
    };
    h.onpointerdown = (e) => {
      e.stopPropagation();
      h.setPointerCapture(e.pointerId);
      video.pause();
      let first = true;
      h.onpointermove = (m) => { move(timeAt(m), first); first = false; };
    };
    h.onpointerup = h.onpointercancel = () => { h.onpointermove = null; };
    h.onkeydown = (e) => {
      const step = { ArrowLeft: -0.1, ArrowRight: 0.1 }[e.key];
      if (!step) return;
      e.preventDefault();
      e.stopPropagation();
      move(edit[side] + step * (e.shiftKey ? 10 : 1), true);
    };
  }
  $('wave').onpointerdown = (e) => {
    if (e.button || e.target.closest('button')) return;
    const from = timeAt(e);
    setSelection(null);
    video.currentTime = from;
    $('wave').setPointerCapture(e.pointerId);
    $('wave').onpointermove = (m) => { const to = timeAt(m); setSelection([Math.min(from, to), Math.max(from, to)]); };
  };
  $('wave').onpointerup = $('wave').onpointercancel = () => { $('wave').onpointermove = null; };

  addEventListener('keydown', (e) => {
    if ($('edit').hidden || $('editor').hidden || $('dropbox-dialog').open || e.target.matches('input:not([type=range]), select')) return;
    if ((e.metaKey || e.ctrlKey) && e.key === 'z') { e.preventDefault(); return undo(); }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === ' ' && !e.target.matches('button, a')) { e.preventDefault(); togglePlay(); }
    if (e.key === 'Backspace' || e.key === 'Delete') cutSelection();
    if (e.key === 'ArrowLeft' && !e.target.matches('input')) video.currentTime = Math.max(0, video.currentTime - 1);
    if (e.key === 'ArrowRight' && !e.target.matches('input')) video.currentTime = Math.min(rec.duration, video.currentTime + 1);
  });

  const dialog = $('dropbox-dialog');
  $('redirect').textContent = `http://localhost:${location.port}/api/dropbox/callback`;
  $('dropbox-settings').onclick = () => dialog.showModal();
  $('dropbox-close').onclick = () => dialog.close();
  $('dropbox-form').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const { url } = await api('POST', 'dropbox/connect', { appKey: $('app-key').value });
      sessionStorage.setItem('after-dropbox', location.hash);
      location.href = url;
    } catch (err) { toast(err.message); }
  };
  $('dropbox-disconnect').onclick = async () => {
    try { await api('POST', 'dropbox/disconnect'); setDropbox({ ...dropbox, connected: false }); } catch (err) { toast(err.message); }
  };
}
