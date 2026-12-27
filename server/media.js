import { spawn } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';
import { FPS, LEVEL_WINDOW, keptSegments, speedOf } from '../public/lib/edits.js';

const running = new Set();
process.on('exit', () => running.forEach((child) => child.kill('SIGKILL')));

function ffmpeg(args, { onProgress, onData, allowFailure = false } = {}) {
  return new Promise((resolve, reject) => {
    const progress = onProgress ? ['-progress', 'pipe:1', '-nostats'] : [];
    const child = spawn(ffmpegPath, ['-hide_banner', '-nostdin', ...progress, ...args]);
    running.add(child);
    let stderr = '';
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-20000); });
    child.stdout.on('data', (d) => {
      if (onData) return onData(d);
      const matches = [...String(d).matchAll(/out_time_us=(\d+)/g)];
      if (matches.length) onProgress?.(Number(matches.at(-1)[1]) / 1e6);
    });
    child.on('error', (err) => { running.delete(child); reject(err); });
    child.on('close', (code) => {
      running.delete(child);
      if (code === 0 || allowFailure) return resolve(stderr);
      const reason = stderr.trim().split('\n').slice(-3).join(' ');
      reject(new Error(`Video processing failed: ${reason}`));
    });
  });
}

export async function probe(file) {
  const info = await ffmpeg(['-i', file], { allowFailure: true });
  const time = info.match(/Duration: (\d+):(\d+):([\d.]+)/);
  const video = info.match(/Video: (\w+).*?, (\d{2,5})x(\d{2,5})/);
  return {
    duration: time ? Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3]) : null,
    videoCodec: video?.[1] ?? null,
    width: video ? Number(video[2]) : null,
    height: video ? Number(video[3]) : null,
    hasAudio: /Audio: /.test(info),
  };
}

// CRF 12 is visually identical to the recording. Lower mostly makes bigger files.
const X264 = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '12', '-profile:v', 'high', '-pix_fmt', 'yuv420p'];
const AAC = ['-c:a', 'aac', '-b:a', '320k'];

/** Turn the raw browser recording into a seekable MP4, without re-encoding video when possible. */
export async function finalize(raw, out, onProgress) {
  const { videoCodec } = await probe(raw);
  if (!videoCodec) throw new Error('This recording has no video in it.');
  const video = videoCodec === 'h264' ? ['-c:v', 'copy'] : X264;
  await ffmpeg(['-y', '-i', raw, ...video, ...AAC, '-movflags', '+faststart', '-f', 'mp4', out], { onProgress });
}

/** Loudness in dB for each LEVEL_WINDOW of audio. Streams, so hours of audio stay cheap. */
export async function loudness(file) {
  const rate = 8000;
  const size = Math.round(rate * LEVEL_WINDOW);
  const levels = [];
  let sum = 0;
  let count = 0;
  let carry = null;
  const push = () => {
    levels.push(Math.round(Math.max(-90, 10 * Math.log10(sum / count / 32768 ** 2 + 1e-12))));
    sum = 0;
    count = 0;
  };
  await ffmpeg(['-i', file, '-vn', '-af', 'aresample=async=1:first_pts=0', '-ac', '1', '-ar', String(rate), '-f', 's16le', 'pipe:1'], {
    onData(data) {
      const buf = carry ? Buffer.concat([carry, data]) : data;
      const even = buf.length - (buf.length % 2);
      for (let i = 0; i < even; i += 2) {
        const v = buf.readInt16LE(i);
        sum += v * v;
        if (++count === size) push();
      }
      carry = even < buf.length ? buf.subarray(even) : null;
    },
  });
  if (count) push();
  return levels;
}

/** The whole sound track as 16-bit mono samples. */
export async function pcm(file, rate) {
  const parts = [];
  await ffmpeg(['-i', file, '-vn', '-af', 'aresample=async=1:first_pts=0', '-ac', '1', '-ar', String(rate), '-f', 's16le', 'pipe:1'], { onData: (d) => parts.push(d) });
  return Buffer.concat(parts);
}

/** Build the ffmpeg arguments for an edit. Cuts land on exact frames so sound stays in sync. */
export function exportArgs(input, out, edit, hasAudio) {
  const snap = (t) => Math.round(t * FPS) / FPS;
  const segments = keptSegments(edit).map(([a, b]) => [snap(a), snap(b)]);
  if (!segments.length) throw new Error('Everything is cut. Keep at least part of the video, then export.');
  const offset = segments[0][0];
  const length = segments.at(-1)[1] - offset;
  // Half-frame margins make each frame fall clearly inside or outside a segment.
  const pick = (margin) => segments
    .map(([a, b]) => `gte(t,${(a - offset - margin).toFixed(4)})*lt(t,${(b - offset - margin).toFixed(4)})`)
    .join('+');
  const speed = speedOf(edit);
  const faster = speed === 1 ? '' : `,setpts=PTS/${speed},fps=${FPS}`;
  const filters = [`[0:v]fps=${FPS},select='${pick(0.5 / FPS)}',setpts=N/${FPS}/TB${faster}[v]`];
  const maps = ['-map', '[v]'];
  if (hasAudio) {
    // Fade for a few milliseconds at every join, so cuts between words do not click.
    const joins = segments.slice(1).flatMap(([a], i) => [segments[i][1], a]).map((t) => (t - offset).toFixed(4));
    const soften = joins.length ? `volume='${joins.map((t) => `clip(abs(t+0.0025-${t})/0.012,0,1)`).join('*')}':eval=frame,` : '';
    // atempo changes the speed of speech without changing its pitch.
    filters.push(`[0:a]aresample=48000:async=1:first_pts=0,asetnsamples=n=240:p=0,${soften}aselect='${pick(0.0025)}',asetpts=N/SR/TB${speed === 1 ? '' : `,atempo=${speed}`}[a]`);
    maps.push('-map', '[a]', ...AAC);
  }
  return ['-y', '-ss', offset.toFixed(4), '-t', length.toFixed(4), '-i', input,
    '-filter_complex', filters.join(';'), ...maps, ...X264, '-r', String(FPS),
    '-movflags', '+faststart', '-f', 'mp4', out];
}

export const exportEdit = (input, out, edit, hasAudio, onProgress) =>
  ffmpeg(exportArgs(input, out, edit, hasAudio), { onProgress });
