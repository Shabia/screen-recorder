// Runs in a worker, so drawing continues at full speed while you use other apps.
// (Browsers slow down hidden pages, but not their workers.)
const FPS = 30;
const canvas = new OffscreenCanvas(1280, 720);
const ctx = canvas.getContext('2d', { alpha: false });
const latest = { screen: null, camera: null };
const feeds = { screen: null, camera: null };
let writer = null;
let busy = false;
let locked = false;
let opts = { layout: 'both', x: 0.12, y: 0.8, size: 0.28, mirror: true, maxHeight: 2304 };
let drawn = null; // the bubble as currently drawn, easing toward where it should be

function resizeTo(width, height) {
  const scale = Math.min(1, (opts.maxHeight * 16) / 9 / width, opts.maxHeight / height);
  const w = Math.round((width * scale) / 2) * 2;
  const h = Math.round((height * scale) / 2) * 2;
  if (w === canvas.width && h === canvas.height) return;
  canvas.width = w;
  canvas.height = h;
  postMessage({ width: w, height: h });
}

async function follow(kind, readable) {
  const reader = readable.getReader();
  feeds[kind]?.cancel().catch(() => {});
  feeds[kind] = reader;
  for (;;) {
    const { value, done } = await reader.read().catch(() => ({ done: true }));
    if (done || feeds[kind] !== reader) { value?.close(); break; }
    latest[kind]?.close();
    latest[kind] = value;
  }
  if (feeds[kind] === reader) clear(kind);
}
function clear(kind) {
  feeds[kind]?.cancel().catch(() => {});
  feeds[kind] = null;
  latest[kind]?.close();
  latest[kind] = null;
}

function drawCamera(frame, x, y, w, h) {
  const scale = Math.max(w / frame.displayWidth, h / frame.displayHeight);
  const sw = w / scale;
  const sh = h / scale;
  ctx.save();
  if (opts.mirror) { ctx.translate(2 * x + w, 0); ctx.scale(-1, 1); }
  ctx.drawImage(frame, (frame.displayWidth - sw) / 2, (frame.displayHeight - sh) / 2, sw, sh, x, y, w, h);
  ctx.restore();
}

function draw() {
  const { screen, camera } = latest;
  if (!locked) {
    if (opts.layout === 'camera') { if (camera) resizeTo(camera.displayWidth, camera.displayHeight); }
    else if (screen) resizeTo(screen.displayWidth, screen.displayHeight);
    else resizeTo(1280, 720);
  }
  const { width: W, height: H } = canvas;
  ctx.fillStyle = '#161616';
  ctx.fillRect(0, 0, W, H);

  if (opts.layout === 'camera') {
    if (camera) drawCamera(camera, 0, 0, W, H);
    return;
  }
  if (screen) {
    const s = Math.min(W / screen.displayWidth, H / screen.displayHeight);
    const w = screen.displayWidth * s;
    const h = screen.displayHeight * s;
    ctx.drawImage(screen, (W - w) / 2, (H - h) / 2, w, h);
  }
  if (!camera || opts.layout !== 'both') { drawn = null; return; }

  // Before a screen is chosen you fill the stage; then you move to your corner.
  const goal = screen ? { x: opts.x, y: opts.y, size: opts.size } : { x: 0.5, y: 0.44, size: 0.66 };
  drawn ??= { ...goal };
  for (const k of ['x', 'y', 'size']) {
    const gap = goal[k] - drawn[k];
    drawn[k] = Math.abs(gap) < 0.002 ? goal[k] : drawn[k] + gap * 0.35;
  }
  const d = drawn.size * H;
  const cx = drawn.x * W;
  const cy = drawn.y * H;
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, d / 2, 0, Math.PI * 2);
  ctx.clip();
  drawCamera(camera, cx - d / 2, cy - d / 2, d, d);
  ctx.restore();
  ctx.lineWidth = Math.max(2, H * 0.004);
  ctx.strokeStyle = '#fff';
  ctx.beginPath();
  ctx.arc(cx, cy, d / 2, 0, Math.PI * 2);
  ctx.stroke();
}

let due = performance.now();
async function tick() {
  due = Math.max(due + 1000 / FPS, performance.now());
  setTimeout(tick, due - performance.now());
  if (!writer || busy) return;
  busy = true;
  try {
    draw();
    await writer.write(new VideoFrame(canvas, { timestamp: Math.round(performance.now() * 1000) }));
  } catch { /* the page stopped the preview */ } finally { busy = false; }
}
tick();

onmessage = ({ data }) => {
  if (data.output) writer = data.output.getWriter();
  if (data.options) opts = { ...opts, ...data.options };
  if ('locked' in data) locked = data.locked;
  if (data.feed) data.readable ? follow(data.feed, data.readable) : clear(data.feed);
};
