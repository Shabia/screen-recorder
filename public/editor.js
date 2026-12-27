import { $, api, toast, wait } from './api.js';
import { LEVEL_WINDOW, cleanEdit, finalDuration, findPauses, formatTime, isUnedited, keptDuration, subtractRange } from './lib/edits.js';

let rec = null;
let edit = null;
let levels = [];
let quiet = null;
let fillers = null; // { found: [{ kind, text, before, after, range }], skipped }
let kind = 'um'; // which filler words the list shows
let hearing = null; // one filler being played as if it were cut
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
/** Bring some parts back, without bringing back other pauses or fillers that overlap them. */
function restore(ranges) {
  const others = [...quiet.pauses, ...(fillers?.found ?? []).map((f) => f.range)].filter((r) => !ranges.includes(r) && isCut(r));
  return [...ranges.reduce((cuts, r) => subtractRange(cuts, r), edit.cuts), ...others];
}
/** Cut one part, or bring it back if it is cut already. */
const toggle = (range) => change({ ...edit, cuts: isCut(range) ? restore([range]) : [...edit.cuts, range] });
/** Cut whatever is left of these parts, or bring them all back if every one is cut. */
function toggleAll(ranges) {
  const left = ranges.filter((r) => !isCut(r));
  change({ ...edit, cuts: left.length ? [...edit.cuts, ...left] : restore(ranges) });
}
/** Replace the marks in part of the timeline, keeping keyboard focus where it was. */
function setMarks(box, marks) {
  const at = [...box.children].indexOf(document.activeElement);
  box.replaceChildren(...marks);
  if (at >= 0) box.children[Math.min(at, box.children.length - 1)]?.focus();
}
const place = ([a, b]) => `left:${pct(a)};width:${pct(b - a)}`;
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
  const spots = fillers?.found ?? [];
  const holds = (cut, r) => cut[0] <= r[0] + 0.01 && cut[1] >= r[1] - 0.01;
  setMarks($('cuts'), edit.cuts.map((cut) => {
    const b = document.createElement('button');
    b.className = `cut ${spots.some((f) => holds(cut, f.range)) ? 'filler' : quiet.pauses.some((p) => holds(cut, p)) ? 'pause' : ''}`;
    b.style.cssText = place(cut);
    b.title = 'Cut out. Click to bring it back.';
    b.setAttribute('aria-label', `Bring back the cut at ${formatTime(cut[0], true)}`);
    b.onclick = () => change({ ...edit, cuts: subtractRange(edit.cuts, cut) });
    return b;
  }));
  setMarks($('pauses'), quiet.pauses.map((p) => mark(p, `Pause at ${formatTime(p[0], true)}, ${(p[1] - p[0]).toFixed(1)} seconds`)));
  setMarks($('filler-marks'), spots.map((f) => {
    const b = mark(f.range, `“${f.text}” at ${formatTime(f.range[0], true)}`);
    const act = b.onclick;
    b.onclick = () => { act(); showFiller(f); };
    return b;
  }));
  const pauses = inside();
  const left = pauses.filter((p) => !isCut(p)).length;
  $('cut-pauses').disabled = !pauses.length;
  $('cut-pauses').textContent = left || !pauses.length ? `Cut ${left && left < pauses.length ? `the other ${left}` : 'all'}` : 'Bring back';
  $('pause-note').textContent = !pauses.length ? 'None found' : left ? `${pauses.length} found, ${pauses.length - left} cut` : `All ${pauses.length} cut`;
  const { speechStart, speechEnd } = quiet;
  $('tidy').disabled = speechStart === null || (edit.start >= speechStart && edit.end <= speechEnd);
  $('tidy-note').textContent = speechStart === null ? 'No sound to go by' : $('tidy').disabled ? 'Trimmed' : `${(Math.max(0, speechStart - edit.start) + Math.max(0, edit.end - speechEnd)).toFixed(1)} seconds to trim`;
  $('undo').disabled = !history.length;
  $('reset').disabled = isUnedited(edit, duration);
  $('total').textContent = formatTime(duration, true);
  const kept = keptDuration(edit);
  const length = finalDuration(edit);
  $('final-length').textContent = isUnedited(edit, duration) ? formatTime(length) : `${formatTime(length)}, down from ${formatTime(duration)}`;
  for (const input of document.querySelectorAll('[name=speed]')) {
    input.checked = Number(input.value) === edit.speed;
    input.nextElementSibling.lastElementChild.textContent = formatTime(kept / Number(input.value));
  }
  video.playbackRate = video.defaultPlaybackRate = edit.speed;
  renderFillers();
  const nothing = kept < 0.05;
  $('youtube').disabled = $('download').disabled = $('dropbox').disabled = working || nothing;
}

/** A pause or filler word under the timeline: filled in when it is cut. */
function mark(range, name) {
  const b = document.createElement('button');
  const cut = isCut(range);
  b.style.cssText = place(range);
  b.setAttribute('aria-pressed', cut);
  b.setAttribute('aria-label', `${name}, cut`);
  b.title = `${name}. Click to ${cut ? 'bring it back' : 'cut it'}.`;
  b.onclick = () => toggle(range);
  return b;
}

const KINDS = {
  um: ['Um, uh', 'Safe to cut together.'],
  phrase: ['Like, you know', 'Can be real words. Check each one.'],
  repeat: ['Repeats', 'Said twice, like “I, I”. Check each one.'],
};
const ofKind = (k) => (fillers?.found ?? []).filter((f) => f.kind === k);
function renderFillers() {
  const found = fillers?.found ?? [];
  const finding = !$('filler-job').hidden;
  $('find-fillers').hidden = Boolean(fillers) || finding;
  $('find-fillers').disabled = working;
  $('filler-review').hidden = !found.length;
  $('filler-marks').dataset.empty = finding ? 'Listening for filler words' : fillers ? 'No filler words found' : 'Find filler words to mark them here';
  $('filler-note').textContent = !fillers
    ? 'Marks every “um”, “uh”, “like” and repeated word. Nothing is cut until you choose.'
    : found.length ? `${found.length} found, ${found.filter((f) => isCut(f.range)).length} cut` : 'None found that can be cut cleanly';
  if (!found.length) return;
  if (!ofKind(kind).length) kind = found[0].kind;
  for (const input of document.querySelectorAll('[name=kind]')) {
    const count = ofKind(input.value).length;
    input.checked = input.value === kind;
    input.disabled = !count;
    input.nextElementSibling.textContent = `${KINDS[input.value][0]} ${count}`;
  }
  const list = ofKind(kind);
  const left = list.filter((f) => !isCut(f.range)).length;
  const missed = fillers.skipped[kind] ?? 0;
  $('filler-advice').textContent = `${KINDS[kind][1]}${missed ? ` ${missed} more run into other words, so they stay.` : ''}`;
  $('cut-fillers').textContent = !left ? 'Bring back' : left === list.length ? `Cut all ${left}` : `Cut the other ${left}`;
  $('cut-fillers').classList.toggle('primary', kind === 'um' && left > 0);
  $('cut-fillers').onclick = () => toggleAll(list.map((f) => f.range));
  const rows = $('filler-list');
  if (rows.dataset.for !== `${rec.id} ${kind}`) {
    rows.dataset.for = `${rec.id} ${kind}`;
    rows.scrollTop = 0;
    rows.replaceChildren(...list.map((f) => {
      const li = document.createElement('li');
      const label = document.createElement('label');
      const tick = Object.assign(document.createElement('input'), { type: 'checkbox', onchange: () => toggle(f.range) });
      const words = document.createElement('span');
      words.append(`${f.before} `, Object.assign(document.createElement('mark'), { textContent: f.text }), ` ${f.after}`);
      const time = Object.assign(document.createElement('small'), { textContent: formatTime(f.range[0]) });
      label.append(tick, words, time);
      const play = Object.assign(document.createElement('button'), { className: 'btn small', textContent: 'Hear it', title: 'Play this part with the word cut out' });
      play.setAttribute('aria-label', `Hear it with “${f.text}” cut, at ${formatTime(f.range[0])}`);
      play.onclick = () => { hearing = f.range; video.currentTime = Math.max(0, f.range[0] - 2); video.play().catch(() => {}); };
      li.append(label, play);
      return li;
    }));
  }
  list.forEach((f, i) => { rows.children[i].querySelector('input').checked = isCut(f.range); });
}
/** Show a filler word in the list after it is clicked on the timeline. */
function showFiller(f) {
  kind = f.kind;
  renderFillers();
  const rows = $('filler-list');
  const row = rows.children[ofKind(kind).indexOf(f)];
  for (const li of rows.children) li.classList.toggle('current', li === row);
  rows.scrollTop = row.offsetTop - rows.offsetTop - rows.clientHeight / 2 + row.clientHeight / 2;
}
async function findFillers() {
  const { id } = rec;
  if (!(await runJob('fillers', 'filler-job'))) return;
  const result = await api('GET', `recordings/${id}/fillers`);
  if (rec?.id !== id) return;
  fillers = result.fillers;
  render();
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
  ctx.fillStyle = '#8d8a84';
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
    const cut = [...edit.cuts, ...(hearing ? [hearing] : [])].find(([a, b]) => t >= a - 0.01 && t < b - 0.02);
    if (cut) { t = cut[1]; video.currentTime = Math.min(t, rec.duration); }
    if (hearing && t > hearing[1] + 2) { hearing = null; video.pause(); }
    if (t >= edit.end - 0.01) { video.pause(); video.currentTime = edit.end; }
  }
  $('now').textContent = formatTime(video.currentTime, true);
  $('playhead').style.left = pct(Math.min(video.currentTime, rec.duration));
  requestAnimationFrame(follow);
}
function togglePlay() {
  hearing = null;
  if (!video.paused) return video.pause();
  if (video.currentTime >= edit.end - 0.05 || video.currentTime < edit.start) video.currentTime = edit.start;
  video.play().catch(() => {});
}

// ---- Export and share ----
async function runJob(path, box = 'job') {
  const mine = session;
  const { id } = rec;
  if (working) return null;
  working = true;
  render();
  $('result').hidden = true;
  const text = $(`${box}-text`);
  const bar = $(`${box}-bar`);
  $(box).hidden = false;
  renderFillers();
  text.textContent = 'Getting ready';
  bar.removeAttribute('value');
  try {
    await saving;
    let job = await api('POST', `recordings/${id}/${path}`);
    while (job?.state === 'running') {
      await wait(400);
      if (mine !== session) return null;
      ({ job } = await api('GET', `recordings/${id}`));
      if (job?.step) text.textContent = `${job.step}, ${Math.round(job.progress * 100)}%`;
      if (job) bar.value = job.progress;
    }
    if (job?.state !== 'done') throw new Error(job?.error ?? 'That did not finish. Try again.');
    return job;
  } catch (err) {
    if (mine === session) toast(err.message);
    return null;
  } finally {
    working = false;
    if (mine === session) { $(box).hidden = true; render(); }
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
  fillers = hearing = null;
  kind = 'um';
  $('filler-list').dataset.for = '';
  $('actions').hidden = $('editor').hidden = $('result').hidden = $('job').hidden = $('filler-job').hidden = $('recover').hidden = true;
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
  const [heard, saved] = await Promise.all([api('GET', `recordings/${id}/levels`), api('GET', `recordings/${id}/fillers`)]);
  if (mine !== session) return;
  levels = heard;
  fillers = saved.fillers;
  edit = cleanEdit(rec.edit, rec.duration);
  quiet = findPauses(levels);
  video.src = `/api/recordings/${id}/video`;
  $('processing').hidden = true;
  $('actions').hidden = $('editor').hidden = false;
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
  $('cut-pauses').onclick = () => toggleAll(inside());
  $('cut-selection').onclick = cutSelection;
  $('undo').onclick = undo;
  $('find-fillers').onclick = findFillers;
  $('filler-kinds').onchange = (e) => { kind = e.target.value; renderFillers(); };
  $('more-menu').onclick = () => $('more-menu').hidePopover();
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
  new ResizeObserver(() => { if (rec && !$('editor').hidden) drawWave(); }).observe($('wave'));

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
