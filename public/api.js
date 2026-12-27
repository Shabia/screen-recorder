export async function api(method, path, data) {
  const raw = data instanceof Blob;
  let res;
  try {
    res = await fetch(`/api/${path}`, {
      method,
      headers: { 'X-Screen-Recorder': '1', 'Content-Type': raw ? 'application/octet-stream' : 'application/json' },
      body: data === undefined ? undefined : raw ? data : JSON.stringify(data),
    });
  } catch {
    throw Object.assign(new Error('Screen Recorder is not running. Start it again in Terminal.'), { offline: true });
  }
  const value = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(value.error ?? 'Something went wrong.'), { status: res.status });
  return value;
}

export const $ = (id) => document.getElementById(id);
export const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let hide;
export function toast(message) {
  clearTimeout(hide);
  $('toast').textContent = message;
  $('toast').hidden = false;
  hide = setTimeout(() => { $('toast').hidden = true; }, 7000);
}
