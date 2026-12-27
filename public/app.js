import { $, api, toast } from './api.js';
import { formatTime } from './lib/edits.js';
import * as recorder from './recorder.js';
import * as editor from './editor.js';

const size = (bytes) => bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`;

async function loadLibrary() {
  const state = await api('GET', 'state');
  editor.setDropbox(state.dropbox);
  const hours = state.freeBytes / 27e9; // the most that best quality can use, 60 Mbit/s
  $('space').textContent = hours > 100 ? 'Room for more than 100 hours' : hours >= 2 ? `Room for at least ${Math.floor(hours)} hours` : `Only ${size(state.freeBytes)} of disk space left`;
  $('recordings').replaceChildren(...state.recordings.map((r) => {
    const li = document.createElement('li');
    const a = document.createElement('a');
    a.href = `#/r/${r.id}`;
    const cell = (cls, text) => { const s = document.createElement('span'); s.className = cls; s.textContent = text; return s; };
    const when = new Date(r.createdAt).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    const detail = r.status === 'ready' ? `${when}, ${size(r.size)}` : r.status === 'processing' ? 'Saving' : 'Interrupted';
    a.append(cell('name', r.title), cell('when hint', detail), cell('length', r.duration ? formatTime(r.duration) : ''));
    li.append(a);
    return li;
  }));
  if (!state.recordings.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'Your finished recordings will appear here, ready to trim and share.';
    $('recordings').append(li);
  }
}

let page = null;
async function show() {
  const id = location.hash.match(/^#\/r\/([\w-]+)$/)?.[1];
  if (recorder.isRecording()) { if (id) { history.replaceState(null, '', '#/'); toast('Finish your recording first.'); } return; }
  if (page === 'record') recorder.close();
  if (page === 'edit') editor.close();
  page = id ? 'edit' : 'record';
  $('record').hidden = Boolean(id);
  $('edit').hidden = !id;
  try {
    if (id) await Promise.all([api('GET', 'state').then((s) => editor.setDropbox(s.dropbox)), editor.open(id)]);
    else {
      loadLibrary().catch((err) => toast(err.message));
      if (recorder.supported) await recorder.open();
      else { $('stage-note').textContent = 'Recording needs Google Chrome or Microsoft Edge. Open this page there.'; $('start').hidden = $('share').hidden = true; }
    }
  } catch (err) {
    toast(err.message);
    if (id && err.status === 404) location.hash = '#/';
  }
}

recorder.setup((id) => { if (id) location.hash = `#/r/${id}`; else loadLibrary(); });
editor.setup();
const back = new URLSearchParams(location.search).get('dropbox');
if (back) {
  history.replaceState(null, '', `/${sessionStorage.getItem('after-dropbox') ?? ''}`);
  toast(back === 'connected' ? 'Dropbox is connected.' : 'Dropbox did not connect. Check the app key and redirect URI, then try again.');
}
addEventListener('hashchange', show);
show();
