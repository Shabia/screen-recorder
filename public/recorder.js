import { $, api, toast, wait } from './api.js';
import { formatTime } from './lib/edits.js';

const CHUNK_MS = 2000;
// High Profile H.264 first, up to 4096 x 2304. The file is kept as is, never re-encoded, unless you edit it.
const FORMATS = ['video/x-matroska;codecs=avc1.640033,opus', 'video/webm;codecs=h264,opus', 'video/x-matroska;codecs=avc1,opus', 'video/mp4;codecs=avc1.640033,mp4a.40.2', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus'];
export const supported = 'MediaStreamTrackProcessor' in window && 'MediaStreamTrackGenerator' in window && Boolean(navigator.mediaDevices?.getDisplayMedia);

const saved = JSON.parse(localStorage.getItem('setup') ?? '{}');
const remember = (changes) => { Object.assign(saved, changes); localStorage.setItem('setup', JSON.stringify(saved)); };

let worker;
let output; // the composited video track
let audio; // { context, destination, analyser, micNode, screenNode }
let camera = null;
let mic = null;
let screen = null;
let live = null; // the recording in progress
let floating = null;
let bubble = { x: saved.x ?? 0.12, y: saved.y ?? 0.8 };
let frame = { width: 1280, height: 720 }; // size of the finished picture
let active = false;
let onFinished = () => {};

const layout = () => document.querySelector('[name=layout]:checked').value;
const size = () => Number(document.querySelector('[name=size]:checked').value);
export const isRecording = () => Boolean(live);

// ---- Preview ----
function startCompositor() {
  if (worker) return;
  worker = new Worker('/compositor.js');
  output = new MediaStreamTrackGenerator({ kind: 'video' });
  worker.postMessage({ output: output.writable }, [output.writable]);
  worker.onmessage = ({ data }) => { frame = data; $('stage').style.aspectRatio = `${data.width} / ${data.height}`; placeBubble(); };
  $('preview').srcObject = new MediaStream([output]);
}
function feed(kind, track) {
  if (!track) return worker.postMessage({ feed: kind });
  const { readable } = new MediaStreamTrackProcessor({ track });
  worker.postMessage({ feed: kind, readable }, [readable]);
}
function placeBubble() {
  // Keep the whole circle inside the picture.
  const ratio = $('stage').clientWidth / $('stage').clientHeight || 16 / 9;
  const r = size() / 2;
  bubble.x = Math.min(Math.max(bubble.x, (r + 0.02) / ratio), 1 - (r + 0.02) / ratio);
  bubble.y = Math.min(Math.max(bubble.y, r + 0.02), 1 - r - 0.02);
  Object.assign($('bubble').style, { left: `${bubble.x * 100}%`, top: `${bubble.y * 100}%`, height: `${size() * 100}%` });
  worker?.postMessage({ options: { ...bubble, size: size() } });
}
function refresh() {
  const mode = layout();
  const needsScreen = mode !== 'camera';
  worker?.postMessage({ options: { layout: mode, mirror: $('mirror').checked, maxHeight: Number($('quality').value) } });
  $('bubble').hidden = !(mode === 'both' && camera && screen);
  $('sizes').hidden = mode !== 'both';
  $('share').hidden = !needsScreen;
  $('share').textContent = screen ? 'Share something else' : 'Choose what to share';
  $('share').classList.toggle('primary', !screen);
  $('start').hidden = needsScreen ? !screen : false;
  $('start').disabled = mode === 'camera' && !camera;
  $('stage-note').textContent = needsScreen && !screen
    ? 'Choose a tab, a window or your whole screen to begin.'
    : mode === 'camera' && !camera ? 'Turn on your camera to record yourself.' : '';
  const whole = screen?.getVideoTracks()[0]?.getSettings().displaySurface === 'monitor';
  $('floating-note').textContent = whole
    ? 'You are sharing your whole screen, so floating controls would appear in the video.'
    : 'A small window with your camera, a timer, Pause and Finish that stays on top.';
  placeBubble();
}

// ---- Camera and microphone ----
const stopStream = (stream) => stream?.getTracks().forEach((t) => { t.onended = null; t.stop(); });

async function setCamera(id) {
  stopStream(camera);
  camera = null;
  feed('camera', null);
  if (id) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { ...(id !== 'default' && { deviceId: { exact: id } }), width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } } });
      if (!active) return stopStream(stream);
      camera = stream;
      const track = stream.getVideoTracks()[0];
      track.onended = () => { camera = null; $('camera').value = ''; feed('camera', null); refresh(); toast('Your camera was disconnected.'); };
      feed('camera', track);
    } catch (err) { toast(deviceError(err, 'camera')); }
  }
  $('camera').value = camera ? camera.getVideoTracks()[0].getSettings().deviceId : '';
  refresh();
}
async function setMic(id) {
  stopStream(mic);
  audio?.micNode?.disconnect();
  mic = null;
  $('mic-note').hidden = true;
  if (id) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { ...(id !== 'default' && { deviceId: { exact: id } }), echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      if (!active) return stopStream(stream);
      mic = stream;
      const track = stream.getAudioTracks()[0];
      track.onended = () => { mic = null; $('mic').value = ''; toast('Your microphone was disconnected. Your voice is no longer being recorded.'); };
      startAudio();
      audio.micNode = audio.context.createMediaStreamSource(stream);
      audio.micNode.connect(audio.destination);
      audio.micNode.connect(audio.analyser);
    } catch (err) { toast(deviceError(err, 'microphone')); }
  }
  $('mic').value = mic ? mic.getAudioTracks()[0].getSettings().deviceId : '';
  if (!mic) { $('mic-note').textContent = 'Your voice will not be recorded.'; $('mic-note').hidden = false; }
}
const deviceError = (err, name) => err.name === 'NotAllowedError'
  ? `Chrome is blocked from using your ${name}. Allow it from the icon left of the address bar, and in System Settings under Privacy & Security.`
  : err.name === 'NotFoundError' ? `No ${name} was found.` : `Your ${name} could not start. Another app may be using it.`;

function startAudio() {
  if (audio) return;
  const context = new AudioContext({ sampleRate: 48000 });
  audio = { context, destination: context.createMediaStreamDestination(), analyser: context.createAnalyser() };
  // A silent source keeps the sound track running, even with no microphone.
  const silence = context.createConstantSource();
  silence.offset.value = 0;
  silence.connect(audio.destination);
  silence.start();
  const data = new Float32Array(audio.analyser.fftSize);
  const meter = () => {
    if (!audio) return;
    audio.analyser.getFloatTimeDomainData(data);
    const rms = Math.sqrt(data.reduce((sum, v) => sum + v * v, 0) / data.length);
    $('level').value = mic ? Math.min(1, Math.max(0, (20 * Math.log10(rms + 1e-6) + 60) / 50)) : 0;
    requestAnimationFrame(meter);
  };
  meter();
}

async function listDevices() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  for (const [id, kind, name] of [['camera', 'videoinput', 'Camera'], ['mic', 'audioinput', 'Microphone']]) {
    const current = $(id).value;
    const found = devices.filter((d) => d.kind === kind && d.deviceId);
    $(id).replaceChildren(new Option('Off', ''), ...found.map((d, i) => new Option(d.label || `${name} ${i + 1}`, d.deviceId)));
    $(id).value = found.some((d) => d.deviceId === current) ? current : '';
  }
}
async function turnOn() {
  $('allow').hidden = true;
  const devices = await navigator.mediaDevices.enumerateDevices();
  const pick = (kind, id) => id === '' ? '' : devices.some((d) => d.kind === kind && d.deviceId === id) ? id : 'default';
  const wanted = { camera: pick('videoinput', saved.camera), mic: pick('audioinput', saved.mic) };
  await Promise.all([setCamera(wanted.camera), setMic(wanted.mic)]);
  await listDevices();
  if (camera) $('camera').value = camera.getVideoTracks()[0].getSettings().deviceId;
  if (mic) $('mic').value = mic.getAudioTracks()[0].getSettings().deviceId;
  if (!camera && !mic && (saved.camera !== '' || saved.mic !== '')) $('allow').hidden = false;
}

// ---- Screen ----
async function chooseScreen() {
  startAudio();
  audio.context.resume();
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 30 }, width: { ideal: 4096 }, height: { ideal: 2304 } },
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      systemAudio: 'include', surfaceSwitching: 'include', selfBrowserSurface: 'exclude', monitorTypeSurfaces: 'include',
    });
  } catch (err) {
    if (!/system/i.test(err.message) && err.name === 'NotAllowedError') return; // closed the picker
    return toast('Chrome cannot see your screen. In System Settings, open Privacy & Security, then Screen & System Audio Recording, and turn on Google Chrome.');
  }
  dropScreen();
  screen = stream;
  const track = stream.getVideoTracks()[0];
  track.contentHint = 'detail';
  track.onended = () => { dropScreen(); if (live) finish(); else refresh(); };
  feed('screen', track);
  if (stream.getAudioTracks().length) {
    audio.screenNode = audio.context.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
    audio.screenNode.connect(audio.destination);
  }
  $('floating').checked = track.getSettings().displaySurface !== 'monitor';
  refresh();
}
function dropScreen() {
  stopStream(screen);
  audio?.screenNode?.disconnect();
  screen = null;
  if (!live) feed('screen', null);
}

// ---- Floating controls ----
async function openFloating() {
  if (!$('floating').checked || !('documentPictureInPicture' in window)) return;
  const surface = screen?.getVideoTracks()[0].getSettings().displaySurface;
  const showFace = camera && layout() === 'both' && surface !== 'monitor';
  try { floating = await documentPictureInPicture.requestWindow({ width: 300, height: showFace ? 300 : 80 }); } catch { return; }
  const doc = floating.document;
  const css = doc.createElement('link');
  css.rel = 'stylesheet';
  css.href = new URL('/style.css', location.href).href;
  doc.head.append(css);
  doc.title = 'Screen Recorder';
  const box = doc.createElement('div');
  box.className = showFace ? 'float' : 'float compact';
  if (showFace) {
    const face = doc.createElement('video');
    Object.assign(face, { muted: true, autoplay: true, playsInline: true, srcObject: camera, className: $('mirror').checked ? 'mirror' : '' });
    box.append(face);
  }
  const row = doc.createElement('div');
  row.className = 'row';
  const button = (text, cls, action) => {
    const b = doc.createElement('button');
    b.textContent = text;
    b.className = cls;
    b.onclick = action;
    return b;
  };
  const clock = doc.createElement('span');
  clock.className = 'clock';
  const pause = button('Pause', 'btn', togglePause);
  row.append(clock, pause, button('Finish', 'btn record', () => finish()));
  box.append(row);
  doc.body.append(box);
  floating.addEventListener('pagehide', () => { floating = null; });
  floating.parts = { clock, pause };
}
function showClock(text) {
  $('clock').textContent = text;
  if (floating) floating.parts.clock.textContent = text;
}

// ---- Recording ----
const elapsed = () => live.before + (live.since ? performance.now() - live.since : 0);

/** Sends pieces to disk in order. If the server is unreachable it waits and tries again, so nothing is lost. */
function uploader(id) {
  const queue = [];
  let seq = 0;
  let working = null;
  let failure = null;
  async function work() {
    while (queue.length) {
      try {
        await api('POST', `recordings/${id}/chunks?seq=${seq}`, queue[0]);
        queue.shift();
        seq++;
        $('save-warning').hidden = true;
      } catch (err) {
        if (err.status && err.status < 500) { failure = err; return; }
        $('save-warning').textContent = `Not saving to disk right now. ${err.message} Keep this tab open; it will catch up.`;
        $('save-warning').hidden = false;
        await wait(1500);
      }
    }
  }
  const go = () => { working ??= work().finally(() => { working = null; if (queue.length && !failure) go(); }); return working; };
  return {
    add(blob) { if (blob.size) { queue.push(blob); go(); } },
    async drain() { while (queue.length && !failure) await go(); if (failure) throw failure; },
  };
}

async function start() {
  if (live) return;
  const mine = { before: 0, since: 0, starting: true };
  live = mine;
  startAudio();
  audio.context.resume();
  await openFloating();
  $('sources').querySelectorAll('input, select').forEach((el) => { if (el.name !== 'size') el.disabled = true; });
  $('deck-ready').hidden = true;
  $('countdown').hidden = false;
  for (let n = 3; n > 0; n--) {
    $('countdown').textContent = n;
    showClock(`Starts in ${n}`);
    await wait(1000);
    if (live !== mine) return; // sharing was stopped during the countdown
  }
  $('countdown').hidden = true;
  try {
    const when = new Date();
    const date = when.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
    const time = when.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }).replace(':', '.');
    const { id } = await api('POST', 'recordings', { title: `Recording ${date}, ${time}` });
    worker.postMessage({ locked: true });
    const mimeType = FORMATS.find((f) => MediaRecorder.isTypeSupported(f));
    const recorder = new MediaRecorder(new MediaStream([output, ...audio.destination.stream.getAudioTracks()]), {
      mimeType, videoBitsPerSecond: Math.min(60e6, Math.max(12e6, frame.width * frame.height * 7.5)), audioBitsPerSecond: 256e3, videoKeyFrameIntervalDuration: 2000,
    });
    const upload = uploader(id);
    recorder.ondataavailable = (e) => { if (live && !live.discarded) upload.add(e.data); };
    recorder.onerror = () => { toast('Recording stopped because of a problem. Everything up to now is saved.'); finish(); };
    Object.assign(live, { id, recorder, upload, starting: false, since: performance.now() });
    recorder.start(CHUNK_MS);
  } catch (err) { toast(err.message); cleanup(); return; }
  $('deck-live').hidden = false;
  live.timer = setInterval(() => { showClock(formatTime(elapsed() / 1000)); document.title = `${live.since ? 'Recording' : 'Paused'} ${formatTime(elapsed() / 1000)}`; }, 250);
}

function togglePause() {
  if (!live?.recorder || live.stopping) return;
  if (live.since) { live.before = elapsed(); live.since = 0; live.recorder.pause(); } else { live.since = performance.now(); live.recorder.resume(); }
  const text = live.since ? 'Pause' : 'Resume';
  $('pause').textContent = text;
  if (floating) floating.parts.pause.textContent = text;
  $('deck').classList.toggle('paused', !live.since);
}

async function halt() {
  live.before = elapsed();
  live.since = 0;
  clearInterval(live.timer);
  if (live.recorder.state !== 'inactive') {
    await new Promise((done) => { live.recorder.addEventListener('stop', done, { once: true }); live.recorder.stop(); });
  }
}
async function finish() {
  if (!live) return;
  if (live.starting) { cleanup(); return; }
  if (live.stopping) return;
  live.stopping = true;
  $('stop').disabled = $('pause').disabled = $('discard').disabled = true;
  const { id, upload } = live;
  try {
    await halt();
    await upload.drain();
    await api('POST', `recordings/${id}/finish`, { seconds: live.before / 1000 });
  } catch (err) { toast(err.message); }
  cleanup();
  window.focus();
  onFinished(id);
}
async function discard() {
  if (!live?.recorder || live.stopping) return;
  if (!confirm('Discard this recording? It will be moved to the Trash.')) return;
  live.stopping = live.discarded = true;
  const { id } = live;
  await halt();
  cleanup();
  dropScreen();
  refresh();
  await api('DELETE', `recordings/${id}`).catch((err) => toast(err.message));
  onFinished(null);
}
function cleanup() {
  clearInterval(live?.timer);
  live = null;
  floating?.close();
  floating = null;
  document.title = 'Screen Recorder';
  worker?.postMessage({ locked: false });
  if (!screen) feed('screen', null);
  $('countdown').hidden = $('deck-live').hidden = true;
  $('deck-ready').hidden = false;
  $('save-warning').hidden = true;
  $('stop').disabled = $('pause').disabled = $('discard').disabled = false;
  $('pause').textContent = 'Pause';
  $('deck').classList.remove('paused');
  $('sources').querySelectorAll('input, select').forEach((el) => { el.disabled = false; });
  showClock('0:00');
  refresh();
}

// ---- Opening and leaving the page ----
export async function open() {
  active = true;
  startCompositor();
  refresh();
  const ask = (name) => navigator.permissions.query({ name }).then((p) => p.state, () => 'prompt');
  const states = await Promise.all([ask('camera'), ask('microphone')]);
  if (!active) return;
  if (states.includes('granted')) await turnOn();
  else { $('allow').hidden = false; await listDevices(); }
}
export function close() {
  active = false;
  stopStream(camera);
  stopStream(mic);
  camera = mic = null;
  if (worker) { feed('camera', null); dropScreen(); worker.terminate(); worker = null; output.stop(); }
  if (audio) { audio.context.close(); audio = null; }
}

export function setup(finished) {
  onFinished = finished;
  for (const [name, value] of [['layout', saved.layout], ['size', saved.size]]) {
    const el = value && document.querySelector(`[name=${name}][value="${value}"]`);
    if (el) el.checked = true;
  }
  if (saved.resolution) $('quality').value = saved.resolution;
  if (saved.mirror === false) $('mirror').checked = false;
  $('allow').onclick = () => { delete saved.camera; delete saved.mic; turnOn(); };
  $('camera').onchange = (e) => { remember({ camera: e.target.value }); setCamera(e.target.value); };
  $('mic').onchange = (e) => { remember({ mic: e.target.value }); setMic(e.target.value); };
  $('share').onclick = chooseScreen;
  $('start').onclick = start;
  $('pause').onclick = togglePause;
  $('stop').onclick = () => finish();
  $('discard').onclick = discard;
  $('sources').onsubmit = (e) => e.preventDefault();
  $('sources').addEventListener('change', () => { remember({ layout: layout(), size: String(size()), resolution: $('quality').value, mirror: $('mirror').checked }); refresh(); });
  navigator.mediaDevices?.addEventListener('devicechange', () => { if (active) listDevices(); });
  // Chrome keeps sound off until the first click on the page.
  addEventListener('pointerdown', () => audio?.context.resume());
  addEventListener('beforeunload', (e) => { if (live) e.preventDefault(); });

  const b = $('bubble');
  b.onpointerdown = (e) => {
    b.setPointerCapture(e.pointerId);
    const box = $('stage').getBoundingClientRect();
    const from = { x: e.clientX, y: e.clientY, bx: bubble.x, by: bubble.y };
    b.onpointermove = (m) => { bubble.x = from.bx + (m.clientX - from.x) / box.width; bubble.y = from.by + (m.clientY - from.y) / box.height; placeBubble(); };
  };
  b.onpointerup = b.onpointercancel = () => { b.onpointermove = null; remember(bubble); };
  b.onkeydown = (e) => {
    const step = { ArrowLeft: [-0.02, 0], ArrowRight: [0.02, 0], ArrowUp: [0, -0.02], ArrowDown: [0, 0.02] }[e.key];
    if (!step) return;
    e.preventDefault();
    bubble.x += step[0];
    bubble.y += step[1];
    placeBubble();
    remember(bubble);
  };
}
