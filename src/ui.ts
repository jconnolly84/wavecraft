// The screen: top bar, play/record buttons, the side panel (effects, sounds, music under voice,
// microphone), dialogs, menus, keyboard shortcuts, importing, saving and exporting.

import { Doc, Track, Project, clipEnd, splitAt, removeRange, extractRange, insertAt, placeOver, processRange } from './model';
import { Engine, Recorder, render, MicSettings, MIC_DEFAULTS } from './engine';
import { Timeline, popupMenu, MenuItem } from './timeline';
import { EFFECTS, GENERATORS, GROUPS, Effect, Generator, Param, learnNoise, hasNoiseProfile } from './dsp';
import { addAsset, encodeWav, keepOnly } from './assets';
import { saveProject, readProject, encodeMp3, writeRecovery, recoveryInfo, readRecovery } from './fileio';
import { h, $, toast, fmtTime, ICONS, download, safeName, clamp, tick, dbToGain, newId } from './util';

const doc = new Doc();
let eng: Engine;
let rec: Recorder;
let tl: Timeline;
let mic: MicSettings = loadMic();
let recState: { track: string; from: number; when: number; cancel?: boolean; newTrack: boolean } | null = null;
let micCheck = false;
let loopOn = false;
let lastSaved = Date.now();
let importTarget: { track?: string; time: number } | null = null;

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const hasAudio = () => doc.project.tracks.some(t => t.clips.length);
const trackEnd = (t: Track) => t.clips.reduce((m, c) => Math.max(m, clipEnd(c)), 0);
const setIcon = (sel: string | HTMLElement, icon: string, label?: string) => {
  const el = typeof sel === 'string' ? $(sel) : sel;
  el.innerHTML = ICONS[icon] + (label ? `<span>${label}</span>` : '');
};

// ================================================================================================
export function start() {
  eng = new Engine();
  rec = new Recorder(eng);
  tl = new Timeline(doc, $('#timeline'));
  wireTop();
  wireTransport();
  buildSide();
  wireTimeline();
  wireKeys();
  wireDrop();
  doc.on(onDocChange);
  newProject('blank', true);
  eng.onEnded = () => { setPlaying(false); showCursor(); };
  requestAnimationFrame(frame);
  setInterval(reminder, 60_000);
  addEventListener('beforeunload', e => { if (doc.changed && hasAudio()) { e.preventDefault(); e.returnValue = ''; } });
  // Mouse clicks should not leave buttons focused (so Space still plays).
  document.addEventListener('click', e => { const b = (e.target as HTMLElement).closest('button'); if (b && e.detail > 0 && !b.closest('dialog')) b.blur(); });
  $('#rate').textContent = `${eng.sr / 1000} kHz`;
  void welcome(true);
  (window as any).wc = { doc, eng, tl, rec: () => rec, cmd, newProject, importBuffers }; // for testing
}

function onDocChange(why: string) {
  ($('#btn-undo') as HTMLButtonElement).disabled = !doc.canUndo;
  ($('#btn-redo') as HTMLButtonElement).disabled = !doc.canRedo;
  const title = $('#title') as HTMLInputElement;
  if (document.activeElement !== title) title.value = doc.project.title;
  const quiet = ['select', 'mix', 'rename', 'colour', 'rec', 'title'];
  if (!quiet.includes(why) && eng.playing && !recState) { eng.stop(); setPlaying(false); }
  if (why === 'mix') eng.setMix(doc.project);
  if (!eng.playing) showCursor();
  if (loopOn) eng.loop = doc.hasRange ? { a: doc.sel.t0, b: doc.sel.t1 } : null;
  selInfo();
  status();
  if (why !== 'select') { scheduleRecovery(); refreshDuck(); }
  fxHint();
}

function showCursor() { tl.playhead = doc.sel.t0; tl.placePlayhead(); clock(doc.sel.t0); }
function clock(t: number) {
  $('#clock').textContent = fmtTime(t, 3);
  $('#clock-sub').textContent = recState ? '● Recording' : `Length ${fmtTime(doc.length, 1)}`;
}
function selInfo() {
  const { t0, t1 } = doc.sel;
  const n = doc.sel.tracks.length;
  const tr = n === 0 ? 'no track selected' : n === 1 ? `on ${doc.track(doc.sel.tracks[0])?.name ?? ''}` : `on ${n} tracks`;
  $('#sel-info').textContent = doc.hasRange ? `Selected ${fmtTime(t0)} to ${fmtTime(t1)} (${(t1 - t0).toFixed(2)} s) ${tr}` : `Cursor at ${fmtTime(t0)} ${tr}`;
}
function status() {
  $('#status').textContent = recState ? '● Recording: press R to stop' : hasAudio() && doc.changed ? 'Changes not saved' : '';
  $('#status').classList.toggle('rec', !!recState);
}

// ---- the animation loop: playhead, clock and level meter ----------------------------------------
let meterLevel = 0, meterHold = 0, holdAt = 0, clipAt = -1e9;
function frame() {
  if (eng.playing) { const p = eng.position(); tl.follow(p); clock(p); }
  drawMeter();
  requestAnimationFrame(frame);
}
function drawMeter() {
  const c = $('#meter') as HTMLCanvasElement;
  const x = c.getContext('2d')!;
  const useMic = !!(recState || micCheck) && !!rec.analyser;
  const lv = useMic ? eng.level(rec.analyser!) : eng.playing ? eng.level() : 0;
  const now = performance.now();
  const db = lv > 0 ? 20 * Math.log10(lv) : -100;
  const f = clamp((db + 60) / 60, 0, 1);
  meterLevel = Math.max(f, meterLevel - 0.025);
  if (f >= meterHold || now - holdAt > 1200) { meterHold = f; holdAt = now; }
  if (lv >= 0.985) clipAt = now;
  const W = c.width, H = c.height;
  x.clearRect(0, 0, W, H);
  x.fillStyle = '#0b0f14'; x.fillRect(0, 0, W, H);
  const g = x.createLinearGradient(0, 0, W, 0);
  g.addColorStop(0, '#22c55e'); g.addColorStop(0.75, '#22c55e'); g.addColorStop(0.8, '#eab308'); g.addColorStop(0.93, '#eab308'); g.addColorStop(0.96, '#ef4444');
  x.fillStyle = g; x.fillRect(0, 3, W * meterLevel, H - 6);
  x.fillStyle = '#e5e7eb'; if (meterHold > 0.01) x.fillRect(Math.min(W - 2, W * meterHold), 2, 2, H - 4);
  x.fillStyle = 'rgba(255,255,255,.12)'; for (const d of [-48, -36, -24, -12, -6, -3]) x.fillRect(Math.round(W * (d + 60) / 60), 0, 1, H);
  const lab = $('#meter-label');
  const txt = now - clipAt < 1500 ? 'Too loud!' : useMic ? 'Microphone' : 'Output';
  if (lab.textContent !== txt) { lab.textContent = txt; lab.classList.toggle('loud', txt === 'Too loud!'); }
}

// ================================================================================================
// Dialogs
type Btn = { label: string; value: string; kind?: 'primary' | 'danger' };
function dialog(title: string, body: (close: (v: string) => void) => (Node | string | null | false)[], buttons: Btn[] = [], cls = ''): Promise<string> {
  const d = $('#dlg') as HTMLDialogElement;
  if (d.open) d.close();
  d.className = cls;
  d.replaceChildren();
  return new Promise(res => {
    let done = false;
    const close = (v: string) => { if (done) return; done = true; d.close(); res(v); };
    d.append(
      h('div', { class: 'dlg-head' }, h('h2', {}, title), h('button', { type: 'button', class: 'icon-btn x', 'aria-label': 'Close', title: 'Close', onclick: () => close('') }, '×')),
      h('div', { class: 'dlg-body' }, ...body(close)),
      buttons.length ? h('div', { class: 'dlg-foot' }, buttons.map(b => h('button', { type: 'button', class: b.kind || '', onclick: () => close(b.value) }, b.label))) : '',
    );
    d.oncancel = e => { e.preventDefault(); close(''); };
    d.showModal();
    (d.querySelector('.dlg-foot .primary, .tpl, .dlg-foot button') as HTMLElement | null)?.focus();
  });
}
const P = (...kids: any[]) => h('p', {}, ...kids);
const alertBox = (title: string, msg: string) => dialog(title, () => [P(msg)], [{ label: 'OK', value: 'ok', kind: 'primary' }]);
async function promptBox(title: string, label: string, value: string): Promise<string | null> {
  const inp = h('input', { value, maxlength: '60', class: 'text' }) as HTMLInputElement;
  inp.addEventListener('keydown', e => { if (e.key === 'Enter') (inp.closest('dialog')!.querySelector('.dlg-foot .primary') as HTMLElement).click(); });
  setTimeout(() => { inp.focus(); inp.select(); });
  const v = await dialog(title, () => [h('label', { class: 'field' }, h('span', {}, label), inp)], [{ label: 'Cancel', value: '' }, { label: 'OK', value: 'ok', kind: 'primary' }]);
  return v === 'ok' ? inp.value.trim() : null;
}
async function busy<T>(msg: string, fn: (prog: (f: number) => void) => Promise<T>): Promise<T> {
  const el = $('#busy'), bar = $('#busy-bar');
  $('#busy-msg').textContent = msg;
  bar.style.width = '0';
  el.hidden = false;
  await new Promise(r => setTimeout(r, 30));
  try { return await fn(f => { bar.style.width = `${Math.round(clamp(f, 0, 1) * 100)}%`; }); }
  finally { el.hidden = true; }
}
async function okToLose(): Promise<boolean> {
  if (!doc.changed || !hasAudio()) return true;
  const v = await dialog('Your changes are not saved', () => [P('If you carry on, the changes since you last saved will be lost. You can save your project first.')],
    [{ label: 'Cancel', value: '' }, { label: 'Carry on without saving', value: 'go', kind: 'danger' }, { label: 'Save project first', value: 'save', kind: 'primary' }]);
  if (v === 'save') { await saveNow(); return true; }
  return v === 'go';
}

// ================================================================================================
// New, open, save, export, recovery
const TEMPLATES: Record<string, { name: string; desc: string; tracks: string[]; tip?: string; icon: string }> = {
  blank: { name: 'Blank project', desc: 'Start with nothing, then record or import', tracks: [], icon: 'plus' },
  voice: { name: 'Voice-over', desc: 'A voice track and a music track', tracks: ['Voice', 'Music'], icon: 'mic',
    tip: 'Record on the Voice track and import music onto the Music track. Then use “Music under voice” on the right to make the music quieter while you talk.' },
  podcast: { name: 'Podcast', desc: 'Two presenters, music and sound effects', tracks: ['Host', 'Guest', 'Music', 'Sound effects'], icon: 'wave',
    tip: 'Click a track, then press Record. Each presenter can have their own track.' },
  advert: { name: 'Radio advert', desc: 'Voice, music and sound effects', tracks: ['Voice', 'Music', 'Sound effects'], icon: 'gen',
    tip: 'Radio adverts are usually 30 seconds long. Watch the Length under the clock.' },
};
function newProject(id: string, quiet = false) {
  const tp = TEMPLATES[id] || TEMPLATES.blank;
  stopAll();
  doc.project = { title: id === 'blank' ? 'My audio' : tp.name, sr: eng.sr, tracks: [] };
  for (const n of tp.tracks) doc.addTrack(n);
  load(doc.project);
  if (!quiet && tp.tip) toast(tp.tip, 'info', 9000);
}
function load(p: Project) {
  stopAll();
  doc.clipboard = null;
  doc.reset(p);
  doc.changed = false;
  keepOnly(doc.historyAssets());
  ($('#title') as HTMLInputElement).value = p.title;
  lastSaved = Date.now();
  tl.fit();
  status();
}
async function welcome(first: boolean) {
  if (!first && !(await okToLose())) return;
  const info = await recoveryInfo().catch(() => null);
  const when = info ? new Date(info.savedAt).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short' }) : '';
  await dialog(first ? 'Welcome to WaveCraft' : 'New or open', close => [
    first ? P('Record your voice, add music and sound effects, edit it on a timeline and export an MP3. Everything stays on this computer: nothing is uploaded.') : null,
    h('h3', {}, 'Start something new'),
    h('div', { class: 'tpls' }, Object.entries(TEMPLATES).map(([id, t]) =>
      h('button', { type: 'button', class: 'tpl', onclick: () => { close('new'); newProject(id); } }, h('span', { class: 'tpl-ic', html: ICONS[t.icon] }), h('strong', {}, t.name), h('span', {}, t.desc)))),
    h('h3', {}, 'Carry on'),
    h('div', { class: 'row wrap' },
      h('button', { type: 'button', class: 'ghost', html: `${ICONS.import}<span>Open my project (.wavecraft)</span>`, onclick: () => { close('open'); ($('#file-project') as HTMLInputElement).click(); } }),
      info && info.tracks ? h('button', { type: 'button', class: 'ghost', onclick: () => { close('rec'); void openRecovery(true); } }, `Carry on where you left off (“${info.title}”, ${when})`) : null),
  ], [], 'wide');
}
async function openProjectFile(f: File, checked = false) {
  if (!checked && !(await okToLose())) return;
  stopAll();
  try {
    const p = await busy('Opening your project…', () => readProject(f));
    load(p);
    toast(`Opened “${p.title}”.`);
  } catch (e) {
    await alertBox('Could not open that file', `${errMsg(e)} Choose a file that ends in .wavecraft (made with Save project).`);
  }
}
async function openRecovery(checked = false) {
  if (!checked && !(await okToLose())) return;
  try {
    const p = await busy('Opening the recovery copy…', () => readRecovery());
    if (!p) { toast('There is no recovery copy in this browser.'); return; }
    load(p);
    doc.changed = true; status();
    toast('Here is your work. Click Save project to keep a copy of it.', 'info', 8000);
  } catch (e) { toast(`The recovery copy could not be opened. ${errMsg(e)}`, 'error'); }
}
async function recoveryDialog() {
  const info = await recoveryInfo().catch(() => null);
  const v = await dialog('Recovery copy', () => [
    P('As you work, WaveCraft keeps a copy of your project in this browser, so you can get it back if the page closes or the computer crashes.'),
    P('It is not a replacement for ', h('strong', {}, 'Save project'), ': it only lives in this browser on this computer, and starting another project replaces it.'),
    info && info.tracks ? h('p', { class: 'box' }, `Last kept: “${info.title}”, ${info.tracks} track${info.tracks === 1 ? '' : 's'}, ${new Date(info.savedAt).toLocaleString('en-GB')}`) : h('p', { class: 'box' }, 'There is no recovery copy yet.'),
  ], info && info.tracks ? [{ label: 'Close', value: '' }, { label: 'Open the recovery copy', value: 'open', kind: 'primary' }] : [{ label: 'Close', value: '' }]);
  if (v === 'open') await openRecovery();
}
let recTimer = 0;
function scheduleRecovery() {
  clearTimeout(recTimer);
  recTimer = window.setTimeout(() => { if (hasAudio()) writeRecovery(doc).catch(() => {}); }, 2500);
}
function reminder() {
  if (doc.changed && hasAudio() && Date.now() - lastSaved > 10 * 60_000) {
    toast('Remember to click Save project, so you have a copy of your work.', 'info', 8000);
    lastSaved = Date.now();
  }
}
async function saveNow() {
  if (!hasAudio()) { toast('There is nothing to save yet. Record or import a sound first.'); return; }
  stopAll();
  try {
    const blob = await busy('Saving your project…', () => saveProject(doc));
    download(blob, `${safeName(doc.project.title)}.wavecraft`);
    doc.changed = false; lastSaved = Date.now(); status();
    toast('Saved to your Downloads folder. To carry on later, use New / open, then Open my project.', 'info', 7000);
  } catch (e) { toast(`Could not save: ${errMsg(e)}`, 'error'); }
}
async function exportMix(kind: 'mp3' | 'wav', selOnly: boolean) {
  const len = doc.length;
  if (len < 0.01) { toast('There is nothing to export yet. Record or import a sound first.'); return; }
  let a = 0, b = len;
  if (selOnly) {
    if (!doc.hasRange) { toast('Select part of the timeline first (drag across it).'); return; }
    a = doc.sel.t0; b = Math.min(doc.sel.t1, len);
    if (b - a < 0.01) { toast('There is no sound in the selected part.'); return; }
  }
  stopAll();
  const sr = kind === 'mp3' ? ([48000, 44100].includes(eng.sr) ? eng.sr : 44100) : eng.sr;
  let quieter = false;
  try {
    await busy(kind === 'mp3' ? 'Making your MP3…' : 'Making your WAV file…', async prog => {
      const ch = await render(doc.project, a, b, sr);
      prog(0.05);
      let pk = 0;
      for (const c of ch) for (let i = 0; i < c.length; i++) { const v = Math.abs(c[i]); if (v > pk) pk = v; }
      if (pk > 1) { quieter = true; const g = 0.98 / pk; for (const c of ch) for (let i = 0; i < c.length; i++) c[i] *= g; }
      const blob = kind === 'mp3' ? await encodeMp3(ch, sr, 192, f => prog(0.05 + f * 0.95)) : encodeWav(ch, sr, 16);
      download(blob, `${safeName(doc.project.title)}${selOnly ? '-selection' : ''}.${kind}`);
    });
    toast(`Your ${kind.toUpperCase()} is in your Downloads folder.${quieter ? ' It was too loud in places, so the whole mix was turned down a little to stop it crackling.' : ''}`, 'info', 7000);
  } catch (e) { toast(`Could not export: ${errMsg(e)}`, 'error'); }
}

// ================================================================================================
// Top bar and transport
function wireTop() {
  setIcon('#btn-undo', 'undo'); setIcon('#btn-redo', 'redo');
  $('#btn-undo').onclick = () => { if (recState) return; stopAll(); doc.undo(); };
  $('#btn-redo').onclick = () => { if (recState) return; stopAll(); doc.redo(); };
  const title = $('#title') as HTMLInputElement;
  title.addEventListener('change', () => { doc.project.title = title.value.trim() || 'My audio'; doc.commit('title'); });
  title.addEventListener('keydown', e => { if (e.key === 'Enter') title.blur(); });
  $('#btn-new').onclick = () => void welcome(false);
  $('#btn-import').onclick = () => { importTarget = null; ($('#file-audio') as HTMLInputElement).click(); };
  $('#file-audio').addEventListener('change', e => {
    const inp = e.target as HTMLInputElement; const files = [...(inp.files || [])]; inp.value = '';
    if (files.length) void importFiles(files, importTarget || undefined);
    importTarget = null;
  });
  $('#file-project').addEventListener('change', e => {
    const inp = e.target as HTMLInputElement; const f = inp.files?.[0]; inp.value = '';
    if (f) void openProjectFile(f, true); // only reachable from New / open, which has already asked
  });
  $('#btn-save').onclick = () => void saveNow();
  $('#btn-export').onclick = () => void exportMix('mp3', false);
  const menu = $('#more-exports') as HTMLDetailsElement;
  menu.querySelectorAll<HTMLButtonElement>('[data-export]').forEach(b => b.onclick = () => {
    menu.open = false;
    const k = b.dataset.export!;
    void exportMix(k.startsWith('mp3') ? 'mp3' : 'wav', k.endsWith('-sel'));
  });
  document.addEventListener('pointerdown', e => { if (menu.open && !menu.contains(e.target as Node)) menu.open = false; });
  $('#btn-help').onclick = () => void help();
  $('#btn-recovery').onclick = () => void recoveryDialog();
  $('#btn-full').onclick = () => { if (document.fullscreenElement) void document.exitFullscreen(); else void document.documentElement.requestFullscreen?.().catch(() => {}); };
}

const EDIT_BTNS: Record<string, [string, string]> = { cut: ['cut', 'Cut'], copy: ['copy', 'Copy'], paste: ['paste', 'Paste'], delete: ['del', 'Delete'], silence: ['silence', 'Silence'], trim: ['trim', 'Trim'], split: ['split', 'Split'], dup: ['dup', 'Duplicate'] };
const ZOOM_BTNS: Record<string, [string, string]> = { in: ['zin', 'Zoom in'], out: ['zout', 'Zoom out'], sel: ['zsel', 'Selection'], fit: ['zfit', 'Fit all'] };
function wireTransport() {
  setIcon('#t-start', 'start'); setIcon('#t-stop', 'stop'); setIcon('#t-rec', 'record'); setIcon('#t-end', 'end'); setIcon('#t-loop', 'loop');
  setPlaying(false);
  $('#t-play').onclick = () => void togglePlay();
  $('#t-stop').onclick = () => stopAll();
  $('#t-rec').onclick = () => void toggleRecord();
  $('#t-start').onclick = () => goTo(0);
  $('#t-end').onclick = () => goTo(doc.length);
  $('#t-loop').onclick = () => toggleLoop();
  document.querySelectorAll<HTMLButtonElement>('[data-cmd]').forEach(b => { const [ic, lab] = EDIT_BTNS[b.dataset.cmd!]; setIcon(b, ic, lab); b.onclick = () => cmd(b.dataset.cmd!); });
  document.querySelectorAll<HTMLButtonElement>('[data-zoom]').forEach(b => { const [ic, lab] = ZOOM_BTNS[b.dataset.zoom!]; setIcon(b, ic, lab); b.onclick = () => zoom(b.dataset.zoom!); });
  const snap = $('#t-snap');
  setIcon(snap, 'snap', 'Snap');
  snap.onclick = () => { tl.snap = !tl.snap; snap.setAttribute('aria-pressed', String(tl.snap)); };
}
function zoom(k: string) { if (k === 'in') tl.zoomBy(1.6); else if (k === 'out') tl.zoomBy(1 / 1.6); else if (k === 'sel') tl.zoomToSel(); else tl.fit(); }
function setPlaying(on: boolean) {
  const b = $('#t-play');
  setIcon(b, on ? 'pause' : 'play');
  b.setAttribute('aria-label', on ? 'Pause' : 'Play');
  b.classList.toggle('on', on);
}
function toggleLoop() {
  loopOn = !loopOn;
  $('#t-loop').setAttribute('aria-pressed', String(loopOn));
  eng.loop = loopOn && doc.hasRange ? { a: doc.sel.t0, b: doc.sel.t1 } : null;
  toast(loopOn ? 'Loop is on: the selection plays over and over.' : 'Loop is off.', 'info', 2500);
}
async function togglePlay() {
  if (recState) return stopRecording();
  if (eng.playing) return pause();
  return play();
}
async function play(from?: number) {
  if (recState) return;
  if (!hasAudio()) { toast('There is nothing to play yet. Press Record, or Import a sound.'); return; }
  eng.stopPreview(); resetPreviewBtn();
  const { t0, t1 } = doc.sel;
  const range = doc.hasRange;
  let a = from ?? t0;
  let b = range ? t1 : Infinity;
  if (from !== undefined && range && (from < t0 || from >= t1)) b = Infinity;
  if (b === Infinity && a >= doc.length - 0.02) a = 0;
  eng.loop = loopOn && range ? { a: t0, b: t1 } : null;
  await eng.play(doc.project, a, b);
  setPlaying(true);
}
function pause() {
  const pos = eng.position();
  eng.stop(); setPlaying(false);
  if (!doc.hasRange) doc.setSel(pos, pos); else showCursor();
}
function stopAll() {
  if (recState) { void stopRecording(); return; }
  eng.stop(); eng.stopPreview(); resetPreviewBtn();
  setPlaying(false);
  showCursor();
}
function goTo(t: number) {
  const playing = eng.playing && !recState;
  doc.setSel(t, t);
  if (playing) void play(t); else showCursor();
  tl.follow(t);
}

// ================================================================================================
// Recording
async function toggleRecord() { if (recState) return stopRecording(); return startRecording(); }
function micError(e: unknown) {
  const n = (e as any)?.name || '';
  if (n === 'NotAllowedError' || n === 'SecurityError') return alertBox('WaveCraft is not allowed to use the microphone', 'Click the padlock or microphone symbol at the left of the address bar, set Microphone to Allow, then press Record again. On a school computer, your teacher may need to allow it.');
  if (n === 'NotFoundError' || n === 'OverconstrainedError') return alertBox('No microphone found', 'Plug in a microphone or headset (or check it is switched on), then press Record again. If you chose a microphone in the Microphone tab, try “Default microphone”.');
  if (n === 'NotReadableError' || n === 'AbortError') return alertBox('The microphone is busy', 'Another program or browser tab is using the microphone (for example a video call). Close it there, then press Record again.');
  return alertBox('The microphone could not start', errMsg(e));
}
async function startRecording() {
  if (!navigator.mediaDevices?.getUserMedia) { await alertBox('Recording is not available here', 'This browser cannot record on this page. Use Chrome, Edge or Firefox, and check the address starts with https.'); return; }
  eng.stop(); eng.stopPreview(); resetPreviewBtn(); setPlaying(false);
  try { await rec.open(mic); } catch (e) { await micError(e); return; }
  const from = doc.sel.t0;
  let tr = doc.selTracks()[0];
  let newTrack = false;
  if (!tr || tr.clips.some(c => clipEnd(c) > from + 0.01)) {
    const n = doc.project.tracks.filter(t => /^Recording/.test(t.name)).length + 1;
    tr = doc.addTrack(`Recording ${n}`); newTrack = true;
  }
  doc.sel = { t0: from, t1: from, tracks: [tr.id] };
  recState = { track: tr.id, from, when: 0, newTrack };
  document.body.classList.add('recording');
  $('#t-rec').setAttribute('aria-pressed', 'true');
  doc.emit('rec');
  tl.focusTrack(tr.id);
  if (mic.countIn && !(await countdown())) { cancelRecording(); return; }
  if (!recState || recState.cancel) { cancelRecording(); return; }
  try { await rec.start(); } catch (e) { cancelRecording(); toast(`Recording could not start: ${errMsg(e)}`, 'error'); return; }
  const when = eng.ctx.currentTime + 0.12;
  recState.when = when;
  eng.recording = true;
  tl.rec = { track: tr.id, start: from, sr: eng.sr, peaks: [], len: 0 };
  rec.onChunk = d => { if (eng.ctx.currentTime >= when) tl.recPeaks(d); };
  await eng.play(doc.project, from, Infinity, when); // you hear the other tracks while you record
  setPlaying(true);
  status(); clock(from);
}
function countdown(): Promise<boolean> {
  const el = $('#countdown');
  el.hidden = false;
  return new Promise(res => {
    let n = 3;
    const step = () => {
      if (!recState || recState.cancel) { el.hidden = true; res(false); return; }
      if (n === 0) { el.hidden = true; res(true); return; }
      el.textContent = String(n--);
      el.classList.remove('pop'); void el.offsetWidth; el.classList.add('pop');
      setTimeout(step, 750);
    };
    step();
  });
}
function cancelRecording() {
  const r = recState; recState = null;
  document.body.classList.remove('recording');
  $('#t-rec').setAttribute('aria-pressed', 'false');
  $('#countdown').hidden = true;
  if (r?.newTrack) { const t = doc.track(r.track); if (t && !t.clips.length) doc.removeTrack(t.id); }
  if (!micCheck) rec.close();
  doc.emit('rec');
}
async function stopRecording() {
  const r = recState;
  if (!r) return;
  if (!r.when) { r.cancel = true; return; }
  recState = null;
  const keepFrom = r.when + rec.latency(mic);
  eng.stop(); eng.recording = false;
  const { data, t } = await rec.stop(keepFrom);
  tl.rec = null;
  document.body.classList.remove('recording');
  $('#t-rec').setAttribute('aria-pressed', 'false');
  setPlaying(false);
  if (!micCheck) rec.close();
  const tr = doc.track(r.track);
  if (!tr) return;
  if (data.length < eng.sr * 0.05) {
    if (r.newTrack && !tr.clips.length) doc.removeTrack(tr.id);
    doc.emit('rec');
    toast('Nothing was recorded. Press Record and wait for the count before you speak.');
    return;
  }
  let pk = 0; for (let i = 0; i < data.length; i++) { const v = Math.abs(data[i]); if (v > pk) pk = v; }
  const a = addAsset([data], eng.sr, 'Recording');
  const c = doc.newClip(a, Math.max(0, r.from + (t - keepFrom)), 'Recording');
  placeOver(tr, [c]);
  doc.commit('record');
  doc.setSel(c.start, clipEnd(c), [tr.id]);
  if (pk < 0.02) toast('The recording is very quiet. Check the right microphone is chosen in the Microphone tab, and speak closer to it.', 'error');
  else if (pk > 0.985) toast('Parts of the recording were too loud and may crackle. Move a little further from the microphone, or turn its level down.', 'error');
  else toast('Recorded. Press Space to listen. Ctrl+Z takes it away.', 'info', 4000);
}

// ================================================================================================
// Editing commands
function need(msg: string) { toast(msg); }
function cmd(name: string) {
  if (recState) return;
  const ts = doc.selTracks();
  const { t0, t1 } = doc.sel;
  const range = doc.hasRange;
  const needRange = () => { if (!ts.length || !range) { need('Select some sound first: drag across a waveform.'); return false; } return true; };
  switch (name) {
    case 'copy':
      if (!needRange()) return;
      doc.clipboard = { len: t1 - t0, tracks: ts.map(t => extractRange(t, t0, t1)) };
      toast('Copied. Click where you want it and press Paste (Ctrl+V).', 'info', 3000);
      return;
    case 'cut':
      if (!needRange()) return;
      stopAll();
      doc.clipboard = { len: t1 - t0, tracks: ts.map(t => extractRange(t, t0, t1)) };
      ts.forEach(t => removeRange(t, t0, t1, true));
      doc.commit('cut'); doc.setSel(t0, t0);
      return;
    case 'delete':
      if (!needRange()) return;
      stopAll();
      ts.forEach(t => removeRange(t, t0, t1, true));
      doc.commit('delete'); doc.setSel(t0, t0);
      return;
    case 'silence':
      if (!needRange()) return;
      stopAll();
      ts.forEach(t => removeRange(t, t0, t1, false));
      doc.commit('silence');
      return;
    case 'trim':
      if (!needRange()) return;
      stopAll();
      ts.forEach(t => { removeRange(t, t1, 1e7, false); removeRange(t, 0, t0, false); });
      doc.commit('trim');
      return;
    case 'split':
      if (!ts.length) { need('Click on a track where you want to split it.'); return; }
      stopAll();
      ts.forEach(t => { splitAt(t, t0); if (range) splitAt(t, t1); });
      doc.commit('split');
      return;
    case 'dup': {
      if (!needRange()) return;
      stopAll();
      const ids: string[] = [];
      for (const t of ts) {
        const n = doc.addTrack(`${t.name} copy`);
        n.clips = extractRange(t, t0, t1).map(c => ({ ...c, start: c.start + t0 }));
        n.gain = t.gain; n.pan = t.pan;
        ids.push(n.id);
      }
      doc.commit('duplicate'); doc.setSel(t0, t1, ids);
      return;
    }
    case 'paste': {
      const cb = doc.clipboard;
      if (!cb) { need('Nothing to paste yet. Select some sound and Copy or Cut it first.'); return; }
      stopAll();
      const all = doc.project.tracks;
      const idx = ts.length ? all.indexOf(ts[0]) : all.length;
      const ids: string[] = [];
      cb.tracks.forEach((clips, i) => {
        const t = all[idx + i] || doc.addTrack();
        if (range) removeRange(t, t0, t1, true);
        insertAt(t, t0, clips, cb.len);
        ids.push(t.id);
      });
      doc.commit('paste'); doc.setSel(t0, t0 + cb.len, ids);
      return;
    }
  }
}

// ================================================================================================
// Timeline menus and dropping files
function wireTimeline() {
  tl.onSeek = t => { if (eng.playing && !recState) void play(t); else { tl.playhead = t; tl.placePlayhead(); clock(t); } };
  tl.onMix = () => eng.setMix(doc.project);
  $('#add-track').onclick = () => { const t = doc.addTrack(); doc.commit('add-track'); doc.setSel(doc.sel.t0, doc.sel.t1, [t.id]); };
  tl.onTrackMenu = (t, x, y) => {
    const i = doc.project.tracks.indexOf(t);
    const items: (MenuItem | null)[] = [
      { label: 'Select the whole track', disabled: !t.clips.length, run: () => doc.setSel(0, trackEnd(t), [t.id]) },
      { label: 'Move up', disabled: i === 0, run: () => { doc.moveTrack(t.id, -1); doc.commit('move-track'); } },
      { label: 'Move down', disabled: i === doc.project.tracks.length - 1, run: () => { doc.moveTrack(t.id, 1); doc.commit('move-track'); } },
      { label: 'Duplicate track', run: () => {
        const n = doc.addTrack(`${t.name} copy`, i + 1);
        n.clips = t.clips.map(c => ({ ...c, id: newId('c') })); n.gain = t.gain; n.pan = t.pan; if (t.env) n.env = t.env.map(p => ({ ...p }));
        doc.commit('duplicate-track');
      } },
      { label: 'Import a sound onto this track…', run: () => { importTarget = { track: t.id, time: doc.sel.t0 }; ($('#file-audio') as HTMLInputElement).click(); } },
      t.env ? { label: 'Remove the volume line', run: () => { delete t.env; doc.commit('env'); } } : null,
      '-',
      { label: 'Delete track', danger: true, run: () => { doc.removeTrack(t.id); doc.commit('delete-track'); } },
    ];
    popupMenu(x, y, items.filter(Boolean) as MenuItem[]);
  };
  tl.onClipMenu = (t, c, at, x, y) => popupMenu(x, y, [
    { label: 'Select this clip', run: () => doc.setSel(c.start, clipEnd(c), [t.id]) },
    { label: 'Split here', run: () => { splitAt(t, at); doc.commit('split'); } },
    { label: 'Louder (+3 dB)', run: () => { c.gain = Math.min(8, c.gain * dbToGain(3)); doc.commit('clip-gain'); } },
    { label: 'Quieter (−3 dB)', run: () => { c.gain = Math.max(0.01, c.gain * dbToGain(-3)); doc.commit('clip-gain'); } },
    { label: 'Normal volume', disabled: Math.abs(c.gain - 1) < 1e-3, run: () => { c.gain = 1; doc.commit('clip-gain'); } },
    { label: 'Remove fades', disabled: !c.fadeIn && !c.fadeOut, run: () => { c.fadeIn = 0; c.fadeOut = 0; doc.commit('fades'); } },
    { label: 'Rename clip…', run: async () => { const n = await promptBox('Rename clip', 'Name', c.name); if (n) { c.name = n; doc.commit('rename'); } } },
    '-',
    { label: 'Delete clip', danger: true, run: () => { t.clips = t.clips.filter(x2 => x2 !== c); doc.commit('delete-clip'); } },
  ]);
  tl.onLaneMenu = (t, at, x, y) => popupMenu(x, y, [
    { label: 'Paste here', disabled: !doc.clipboard, run: () => { doc.setSel(at, at, [t.id]); cmd('paste'); } },
    { label: 'Import a sound here…', run: () => { doc.setSel(at, at, [t.id]); importTarget = { track: t.id, time: at }; ($('#file-audio') as HTMLInputElement).click(); } },
    { label: 'Add a sound effect or beep here…', run: () => { doc.setSel(at, at, [t.id]); showTab('gen'); } },
    { label: 'Select the whole track', disabled: !t.clips.length, run: () => doc.setSel(0, trackEnd(t), [t.id]) },
  ]);
}
function wireDrop() {
  const tlEl = $('#timeline');
  let depth = 0;
  const isFiles = (e: DragEvent) => [...(e.dataTransfer?.types || [])].includes('Files');
  tlEl.addEventListener('dragenter', e => { if (!isFiles(e)) return; e.preventDefault(); depth++; tlEl.classList.add('drop'); });
  tlEl.addEventListener('dragover', e => { if (!isFiles(e)) return; e.preventDefault(); e.dataTransfer!.dropEffect = 'copy'; });
  tlEl.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; tlEl.classList.remove('drop'); } });
  tlEl.addEventListener('drop', e => {
    if (!isFiles(e)) return;
    e.preventDefault(); depth = 0; tlEl.classList.remove('drop');
    const files = [...(e.dataTransfer?.files || [])];
    if (!files.length) return;
    const hit = tl.hit(e.clientX, e.clientY);
    void importFiles(files, { track: hit.track?.id, time: hit.time });
  });
  // Dropping elsewhere on the page should not open the file in the browser.
  addEventListener('dragover', e => e.preventDefault());
  addEventListener('drop', e => e.preventDefault());
}
async function importFiles(files: File[], target?: { track?: string; time: number }) {
  const proj = files.find(f => /\.(wavecraft|zip)$/i.test(f.name));
  if (proj) return openProjectFile(proj);
  if (recState) return;
  stopAll();
  const bufs: { name: string; ch: Float32Array[]; sr: number }[] = [];
  await busy(files.length > 1 ? `Reading ${files.length} sounds…` : 'Reading the sound…', async prog => {
    for (const [i, f] of files.entries()) {
      try {
        const buf = await eng.ctx.decodeAudioData(await f.arrayBuffer());
        const ch: Float32Array[] = [];
        for (let c = 0; c < Math.min(2, buf.numberOfChannels); c++) ch.push(buf.getChannelData(c).slice());
        bufs.push({ name: f.name.replace(/\.[^.]+$/, '').slice(0, 40), ch, sr: buf.sampleRate });
      } catch {
        toast(`Could not read “${f.name}”. Try an MP3, WAV or M4A file.`, 'error');
      }
      prog((i + 1) / files.length);
      await tick();
    }
  });
  importBuffers(bufs, target);
}
function importBuffers(bufs: { name: string; ch: Float32Array[]; sr: number }[], target?: { track?: string; time: number }) {
  if (!bufs.length) return;
  const wasEmpty = !hasAudio();
  const ids: string[] = [];
  let first = true, s0 = 0, s1 = 0;
  for (const b of bufs) {
    const a = addAsset(b.ch, b.sr, b.name);
    let t = first && target?.track ? doc.track(target.track) : undefined;
    if (!t) t = doc.project.tracks.find(x => !x.clips.length && ids.length === 0 && !target?.track && x === doc.selTracks()[0]) || doc.addTrack(b.name.slice(0, 24));
    const at = target ? target.time : 0;
    const c = doc.newClip(a, at, b.name);
    placeOver(t, [c]);
    ids.push(t.id); first = false;
    s0 = at; s1 = Math.max(s1, clipEnd(c));
  }
  doc.commit('import');
  doc.setSel(s0, s1, ids);
  if (wasEmpty || s1 > tl.view.start + tl.span()) tl.fit();
  toast(bufs.length > 1 ? `Added ${bufs.length} sounds.` : `Added “${bufs[0].name}”.`, 'info', 3000);
}

// ================================================================================================
// Side panel
const TABS: [string, string, string][] = [['fx', 'Effects', 'fx'], ['gen', 'Sounds', 'gen'], ['duck', 'Music under voice', 'track'], ['mic', 'Microphone', 'mic']];
function buildSide() {
  const tabs = $('#side-tabs'), body = $('#side-body');
  for (const [id, label, icon] of TABS) {
    tabs.append(h('button', { type: 'button', role: 'tab', 'data-tab': id, 'aria-selected': 'false', html: `${ICONS[icon]}<span>${label}</span>`, onclick: () => showTab(id) }));
  }
  body.append(fxPanel(), genPanel(), duckPanel(), micPanel());
  showTab('fx');
}
function showTab(id: string) {
  document.querySelectorAll('#side-tabs [role=tab]').forEach(b => b.setAttribute('aria-selected', String((b as HTMLElement).dataset.tab === id)));
  document.querySelectorAll<HTMLElement>('#side-body .panel').forEach(p => { p.hidden = p.dataset.tab !== id; });
  if (id === 'duck') refreshDuck();
  if (id === 'mic') void refreshDevices();
  if (id !== 'mic' && micCheck) toggleMicCheck(false);
}
function paramControl(p: Param, vals: Record<string, any>) {
  if (p.options) {
    const s = h('select', { 'aria-label': p.label }, p.options.map(([v, l]) => h('option', { value: v, selected: v === p.value }, l))) as HTMLSelectElement;
    s.onchange = () => { vals[p.id] = s.value; };
    return h('label', { class: 'param' }, h('span', {}, p.label), s);
  }
  const out = h('output', {});
  const show = () => { out.textContent = `${vals[p.id]}${p.unit ? ` ${p.unit}` : ''}`; };
  const r = h('input', { type: 'range', min: String(p.min), max: String(p.max), step: String(p.step ?? 1), value: String(p.value), 'aria-label': p.label, title: 'Double-click to reset' }) as HTMLInputElement;
  r.oninput = () => { vals[p.id] = +r.value; show(); };
  r.ondblclick = () => { r.value = String(p.value); vals[p.id] = p.value; show(); };
  show();
  return h('label', { class: 'param' }, h('span', {}, p.label, out), r);
}
const defaults = (ps: Param[]) => Object.fromEntries(ps.map(p => [p.id, p.value]));

/** What an effect works on: the selection, or the whole of the selected tracks. */
function target(): { a: number; b: number; tracks: Track[]; whole: boolean } | null {
  const ts = doc.selTracks();
  if (!ts.length) { toast('Click on a track first (or drag across the part you want to change).'); return null; }
  if (doc.hasRange) return { a: doc.sel.t0, b: doc.sel.t1, tracks: ts, whole: false };
  const end = Math.max(...ts.map(trackEnd));
  if (end <= 0) { toast('This track has no sound on it yet.'); return null; }
  return { a: 0, b: end, tracks: ts, whole: true };
}
function fxHint() {
  const el = document.getElementById('fx-hint'); if (!el) return;
  const n = doc.sel.tracks.length;
  el.textContent = !n ? 'Click a track, or drag across the part you want to change, then pick an effect.'
    : doc.hasRange ? `Effects change the selected part (${(doc.sel.t1 - doc.sel.t0).toFixed(1)} s${n > 1 ? `, ${n} tracks` : ''}).`
    : `Nothing is selected, so effects change the whole of ${n > 1 ? 'the selected tracks' : `“${doc.track(doc.sel.tracks[0])?.name}”`}. Drag across a waveform to change just part of it.`;
}

let previewBtn: HTMLButtonElement | null = null;
function resetPreviewBtn() { if (previewBtn) { previewBtn.textContent = 'Preview'; previewBtn.classList.remove('on'); previewBtn = null; } }
async function previewFx(fx: Effect, vals: Record<string, any>, btn: HTMLButtonElement) {
  if (recState) return;
  const was = previewBtn;
  eng.stopPreview(); resetPreviewBtn();
  if (was === btn) return;
  const r = target(); if (!r) return;
  eng.stop(); setPlaying(false);
  try {
    const b = Math.min(r.b, r.a + 10);
    const ch = await render(doc.project, r.a, b, eng.sr, r.tracks.map(t => t.id));
    const out = await fx.run(ch, eng.sr, { ...vals });
    previewBtn = btn; btn.textContent = 'Stop'; btn.classList.add('on');
    await eng.preview(out, eng.sr, () => resetPreviewBtn());
  } catch (e) { toast(errMsg(e), 'error'); }
}
async function applyFx(fx: Effect, vals: Record<string, any>) {
  if (recState) return;
  const r = target(); if (!r) return;
  stopAll();
  const snap = JSON.stringify(doc.project);
  try {
    let n = 0;
    await busy(`${fx.name}…`, async prog => {
      for (const [i, t] of r.tracks.entries()) {
        n += await processRange(t, r.a, r.b, (ch, sr) => fx.run(ch, sr, { ...vals }));
        prog((i + 1) / r.tracks.length);
      }
    });
    if (!n) { doc.project = JSON.parse(snap); doc.emit('history'); toast('There is no sound in the selected part.'); return; }
    doc.commit('fx');
    toast(`${fx.name}: done.${r.whole ? ' Nothing was selected, so it changed the whole track.' : ''} Ctrl+Z to undo.`, 'info', 4500);
  } catch (e) {
    doc.project = JSON.parse(snap); doc.emit('history');
    toast(errMsg(e), 'error');
  }
}
function fxPanel() {
  const wrap = h('div', { class: 'panel', 'data-tab': 'fx' });
  wrap.append(h('p', { class: 'hint', id: 'fx-hint' }));
  for (const g of GROUPS) {
    wrap.append(h('h3', {}, g));
    for (const fx of EFFECTS.filter(e => e.group === g)) wrap.append(fxCard(fx, wrap));
  }
  return wrap;
}
function fxCard(fx: Effect, wrap: HTMLElement) {
  const vals = defaults(fx.params);
  const prev = h('button', { type: 'button', class: 'ghost', title: 'Listen to the first few seconds with this effect (nothing is changed)' }, 'Preview') as HTMLButtonElement;
  const apply = h('button', { type: 'button', class: 'primary' }, 'Apply');
  prev.onclick = () => void previewFx(fx, vals, prev);
  apply.onclick = () => void applyFx(fx, vals);
  const d = h('details', { class: 'card', 'data-fx': fx.id },
    h('summary', { title: fx.tip }, fx.name),
    h('div', { class: 'card-body' },
      h('p', { class: 'small' }, fx.tip + (fx.changesLength ? ' (This changes the length.)' : '')),
      fx.id === 'noise' ? noiseLearn() : null,
      fx.params.map(p => paramControl(p, vals)),
      h('div', { class: 'row' }, prev, apply)));
  d.addEventListener('toggle', () => { if (d.open) wrap.querySelectorAll('details[open]').forEach(o => { if (o !== d) (o as HTMLDetailsElement).open = false; }); });
  return d;
}
function noiseLearn() {
  const st = h('span', { class: 'small ok' }, hasNoiseProfile() ? 'Noise learned ✓' : '');
  const b = h('button', { type: 'button', class: 'ghost' }, 'Learn the noise');
  b.onclick = async () => {
    const ts = doc.selTracks();
    if (!doc.hasRange || !ts.length) { toast('First drag across a second or two where there is only background noise (no talking).', 'info', 6000); return; }
    try {
      const ch = await render(doc.project, doc.sel.t0, doc.sel.t1, eng.sr, ts.map(t => t.id));
      learnNoise(ch);
      st.textContent = 'Noise learned ✓';
      toast('Noise learned. Now select the part to clean (or click the track to clean all of it) and click Apply.', 'info', 7000);
    } catch (e) { toast(errMsg(e), 'error'); }
  };
  return h('div', { class: 'learn' },
    h('p', { class: 'small' }, h('strong', {}, 'Step 1: '), 'drag across a second or two of just the background noise, then click:'),
    h('div', { class: 'row' }, b, st),
    h('p', { class: 'small' }, h('strong', {}, 'Step 2: '), 'select the part to clean (or click the track to clean all of it) and click Apply.'));
}

// ---- Sounds (generators) ----
function genPanel() {
  const wrap = h('div', { class: 'panel', 'data-tab': 'gen' });
  wrap.append(h('p', { class: 'hint' }, 'Adds a sound at the cursor on the selected track. If part of a track is selected, the new sound replaces that part (great for bleeping out a word).'));
  for (const g of GENERATORS) wrap.append(genCard(g, wrap));
  return wrap;
}
function genCard(g: Generator, wrap: HTMLElement) {
  const vals = defaults(g.params);
  const prev = h('button', { type: 'button', class: 'ghost' }, 'Preview') as HTMLButtonElement;
  const add = h('button', { type: 'button', class: 'primary' }, 'Add it');
  prev.onclick = async () => {
    const was = previewBtn; eng.stopPreview(); resetPreviewBtn(); if (was === prev) return;
    const len: number = doc.hasRange ? doc.sel.t1 - doc.sel.t0 : +(vals.len ?? 2);
    previewBtn = prev; prev.textContent = 'Stop'; prev.classList.add('on');
    await eng.preview(g.make(eng.sr, Math.min(len, 10), vals), eng.sr, () => resetPreviewBtn());
  };
  add.onclick = () => addGenerated(g, vals);
  const d = h('details', { class: 'card', 'data-gen': g.id },
    h('summary', { title: g.tip }, g.name),
    h('div', { class: 'card-body' }, h('p', { class: 'small' }, g.tip), g.params.map(p => paramControl(p, vals)), h('div', { class: 'row' }, prev, add)));
  d.addEventListener('toggle', () => { if (d.open) wrap.querySelectorAll('details[open]').forEach(o => { if (o !== d) (o as HTMLDetailsElement).open = false; }); });
  return d;
}
function addGenerated(g: Generator, vals: Record<string, any>) {
  if (recState) return;
  stopAll();
  const range = doc.hasRange;
  const at = doc.sel.t0;
  const len = range ? doc.sel.t1 - doc.sel.t0 : +(vals.len ?? 2);
  let t = doc.selTracks()[0];
  if (!t) t = doc.addTrack(g.id === 'beep' ? 'Beeps' : 'Sounds');
  const a = addAsset(g.make(eng.sr, len, vals), eng.sr, g.name);
  const c = doc.newClip(a, at, g.name.replace(/ \(.*/, ''));
  if (range) placeOver(t, [c]);
  else insertAt(t, at, [{ ...c, start: 0 }], c.dur);
  doc.commit('generate');
  doc.setSel(at, at + c.dur, [t.id]);
}

// ---- Music under voice (auto-duck) ----
let duckVoice: HTMLSelectElement, duckMusic: HTMLSelectElement;
const duckVals = { amount: -15, fade: 0.5, sens: -38 };
function duckPanel() {
  duckVoice = h('select', { 'aria-label': 'Voice track' }) as HTMLSelectElement;
  duckMusic = h('select', { 'aria-label': 'Music track' }) as HTMLSelectElement;
  const params: Param[] = [
    { id: 'amount', label: 'Make the music quieter by', min: -30, max: -3, step: 1, value: -15, unit: 'dB' },
    { id: 'fade', label: 'Fade time', min: 0.1, max: 2, step: 0.1, value: 0.5, unit: 's' },
    { id: 'sens', label: 'Count as talking when louder than', min: -55, max: -20, step: 1, value: -38, unit: 'dB' },
  ];
  const go = h('button', { type: 'button', class: 'primary' }, 'Make the music quieter under the voice');
  const off = h('button', { type: 'button', class: 'ghost' }, 'Remove it');
  go.onclick = () => void makeDuck();
  off.onclick = () => { const m = doc.track(duckMusic.value); if (m?.env) { delete m.env; doc.commit('env'); toast('The music is back to its normal volume.'); } else toast('That track has no volume line.'); };
  return h('div', { class: 'panel', 'data-tab': 'duck' },
    h('p', { class: 'hint' }, 'Turns the music down automatically whenever someone is talking, and back up in the gaps. A yellow line on the music track shows its volume.'),
    h('label', { class: 'param' }, h('span', {}, 'The voice is on'), duckVoice),
    h('label', { class: 'param' }, h('span', {}, 'The music is on'), duckMusic),
    params.map(p => paramControl(p, duckVals)),
    h('div', { class: 'row wrap' }, go, off),
    h('p', { class: 'small' }, 'If you change the voice later, click the button again to redo the line.'));
}
function refreshDuck() {
  if (!duckVoice) return;
  const ts = doc.project.tracks;
  const fill = (s: HTMLSelectElement, guess: RegExp, avoid?: string) => {
    const cur = s.value;
    s.replaceChildren(...ts.map(t => h('option', { value: t.id }, t.name)));
    if (ts.find(t => t.id === cur)) s.value = cur;
    else { const g = ts.find(t => guess.test(t.name) && t.id !== avoid) || ts.find(t => t.id !== avoid); if (g) s.value = g.id; }
  };
  fill(duckVoice, /voice|host|guest|record|narrat/i);
  fill(duckMusic, /music|song|backing/i, duckVoice.value);
}
async function makeDuck() {
  const v = doc.track(duckVoice.value), m = doc.track(duckMusic.value);
  if (!v || !m) { toast('You need two tracks: one with a voice and one with music.'); return; }
  if (v === m) { toast('Choose different tracks for the voice and the music.'); return; }
  if (!v.clips.length || !m.clips.length) { toast('Both tracks need some sound on them first.'); return; }
  stopAll();
  const len = trackEnd(v), SR = 8000, FR = 0.05;
  const ch = await busy('Listening for the voice…', () => render({ ...doc.project, tracks: [{ ...v, mute: false, solo: false, env: undefined }] }, 0, len, SR));
  const x = ch[0], fr = Math.round(SR * FR), thr = dbToGain(duckVals.sens);
  const regions: [number, number][] = [];
  for (let i = 0; i < x.length; i += fr) {
    let s = 0, n = 0;
    for (let k = i; k < Math.min(x.length, i + fr); k++) { s += x[k] * x[k]; n++; }
    if (Math.sqrt(s / Math.max(1, n)) < thr) continue;
    const a = i / SR, b = (i + fr) / SR, last = regions[regions.length - 1];
    if (last && a - last[1] < Math.max(0.6, duckVals.fade * 2)) last[1] = b; else regions.push([a, b]);
  }
  const keep = regions.filter(([a, b]) => b - a >= 0.15);
  if (!keep.length) { toast('No talking was found on that track. Try a lower “Count as talking” level.'); return; }
  const gd = dbToGain(duckVals.amount), f = duckVals.fade;
  const env: { t: number; g: number }[] = [];
  for (const [a, b] of keep) {
    const s = Math.max(0, a - f);
    if (s > 0) env.push({ t: s, g: 1 });
    env.push({ t: Math.max(a, s), g: gd }, { t: b, g: gd }, { t: b + f, g: 1 });
  }
  if (env[0].t > 0) env.unshift({ t: 0, g: 1 });
  m.env = env;
  doc.commit('duck');
  toast(`Done: the music gets quieter ${keep.length} time${keep.length === 1 ? '' : 's'}. The yellow line shows its volume. Ctrl+Z to undo.`, 'info', 6000);
}

// ---- Microphone ----
function loadMic(): MicSettings { try { return { ...MIC_DEFAULTS, ...JSON.parse(localStorage.getItem('wavecraft-mic') || '{}') }; } catch { return { ...MIC_DEFAULTS }; } }
const saveMic = () => { try { localStorage.setItem('wavecraft-mic', JSON.stringify(mic)); } catch { /* private mode */ } };
let micSel: HTMLSelectElement, micBtn: HTMLButtonElement;
function micPanel() {
  micSel = h('select', { 'aria-label': 'Microphone' }, h('option', { value: '' }, 'Default microphone')) as HTMLSelectElement;
  micSel.onchange = async () => { mic.deviceId = micSel.value; saveMic(); if (micCheck) { try { await rec.open(mic); } catch (e) { toggleMicCheck(false); await micError(e); } } };
  const cb = (key: 'noise' | 'countIn', label: string, tip: string) => {
    const i = h('input', { type: 'checkbox', checked: mic[key] }) as HTMLInputElement;
    i.onchange = () => { mic[key] = i.checked; saveMic(); };
    return h('label', { class: 'check', title: tip }, i, h('span', {}, label));
  };
  const corr = h('input', { type: 'number', min: '-500', max: '500', step: '5', value: String(mic.correctionMs), class: 'num' }) as HTMLInputElement;
  corr.onchange = () => { mic.correctionMs = clamp(+corr.value || 0, -500, 500); corr.value = String(mic.correctionMs); saveMic(); };
  micBtn = h('button', { type: 'button', class: 'primary', html: `${ICONS.mic}<span>Check my microphone</span>` }) as HTMLButtonElement;
  micBtn.onclick = () => toggleMicCheck(!micCheck);
  return h('div', { class: 'panel', 'data-tab': 'mic' },
    h('label', { class: 'param' }, h('span', {}, 'Microphone'), micSel),
    h('div', { class: 'row' }, micBtn),
    h('p', { class: 'small', id: 'mic-note' }, 'Speak normally. The meter at the top should reach the yellow, but not the red.'),
    cb('countIn', 'Count 3, 2, 1 before recording', 'Gives you time to get ready'),
    cb('noise', 'Reduce background noise while recording', 'Uses the browser’s own noise reduction. Turn it off for music or singing.'),
    h('label', { class: 'param' }, h('span', {}, 'Line-up correction (ms)'), corr),
    h('p', { class: 'small' }, 'Only needed if your recording ends up slightly late or early compared with the music. Bigger numbers move it earlier.'),
    h('h3', {}, 'Tips for a good recording'),
    h('ul', { class: 'tips' },
      h('li', {}, 'Wear headphones when you record over music, so the music is not recorded too.'),
      h('li', {}, 'Record in a quiet room with soft things around (curtains, cushions) to cut echo.'),
      h('li', {}, 'Keep the same distance from the microphone: about a hand’s width.'),
      h('li', {}, 'Leave a second of silence at the start. You can use it with Noise reduction.')));
}
async function refreshDevices() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  const devs = (await navigator.mediaDevices.enumerateDevices().catch(() => [])).filter(d => d.kind === 'audioinput' && d.deviceId !== 'default' && d.deviceId !== 'communications');
  micSel.replaceChildren(h('option', { value: '' }, 'Default microphone'), ...devs.map((d, i) => h('option', { value: d.deviceId }, d.label || `Microphone ${i + 1}`)));
  micSel.value = devs.find(d => d.deviceId === mic.deviceId) ? mic.deviceId : '';
}
function toggleMicCheck(on: boolean) {
  if (on) {
    if (recState) return;
    void rec.open(mic).then(() => { micCheck = true; micBtn.classList.add('on'); micBtn.innerHTML = `${ICONS.stop}<span>Stop checking</span>`; void refreshDevices(); $('#mic-note').textContent = `Listening to: ${rec.deviceLabel || 'your microphone'}. Speak normally: the meter at the top should reach the yellow, but not the red.`; })
      .catch(e => { void micError(e); });
  } else {
    micCheck = false;
    micBtn?.classList.remove('on');
    if (micBtn) micBtn.innerHTML = `${ICONS.mic}<span>Check my microphone</span>`;
    if (!recState) rec.close();
  }
}

// ================================================================================================
// Help
function help() {
  const sec = (title: string, ...items: any[]) => h('section', {}, h('h3', {}, title), ...items);
  const ul = (...li: any[]) => h('ul', {}, li.map(x => h('li', {}, x)));
  const k = (s: string) => h('kbd', {}, s);
  return dialog('How to use WaveCraft', () => [
    sec('Recording',
      ul('Click a track, then press the red Record button (or R). After the 3, 2, 1 count, speak.',
        'Press Record again (or Space) to stop.',
        'If the track already has sound after the cursor, WaveCraft records onto a new track, so nothing is lost.',
        'You hear the other tracks while you record. Wear headphones so they are not recorded too.',
        'Choose your microphone and check its level in the Microphone tab.')),
    sec('Playing and selecting',
      ul(['Press ', k('Space'), ' to play and pause. Click the ruler or a track to move the cursor.'],
        'Drag across a waveform to select part of it. Drag over several tracks to select them all.',
        ['Hold ', k('Shift'), ' and click to make the selection bigger. Double-click a clip to select all of it.'],
        ['Zoom with the buttons, ', k('Ctrl'), ' + mouse wheel, or ', k('Ctrl'), '+', k('1'), ' and ', k('Ctrl'), '+', k('3'), '. Scroll along with ', k('Shift'), ' + mouse wheel.'])),
    sec('Editing',
      ul('Cut, Copy, Paste, Delete: like a word processor, but for sound. Delete and Cut close up the gap.',
        'Silence: makes the selected part silent but leaves the gap.',
        'Trim: keeps only the selected part.',
        'Split: cuts a clip in two at the cursor, so you can move the pieces.',
        'Drag the coloured strip at the top of a clip to move it, even onto another track.',
        'Drag the edge of a clip to trim it. Drag the white dots at the top to fade in or out.',
        'Right-click a clip or track for more (louder, quieter, rename, delete).')),
    sec('Effects and sounds',
      ul('Select part of a track (or click a track for all of it), open an effect, try Preview, then Apply.',
        'Noise reduction: first select a moment of just the background noise and click Learn the noise.',
        'Sounds: add silence, a tone, a beep (to bleep out a word) or noise.',
        'Music under voice: makes the music quieter automatically while someone talks.')),
    sec('Saving and exporting',
      ul('Save project downloads a .wavecraft file with all your tracks. Open it again later with New / open.',
        'Export MP3 mixes all the tracks into one MP3 to use in a video, a podcast or a website.',
        'WaveCraft also keeps a recovery copy in this browser. See Recovery at the top.',
        'Your sound never leaves your computer: nothing is uploaded.')),
    sec('Keyboard shortcuts',
      h('table', { class: 'keys' }, ([
        ['Space', 'Play / pause'], ['R', 'Record / stop'], ['Home / End', 'Go to the start / end'], ['L', 'Loop the selection'],
        ['Ctrl+Z / Ctrl+Y', 'Undo / redo'], ['Ctrl+X / C / V', 'Cut / copy / paste'], ['Delete', 'Delete the selection'],
        ['Ctrl+A', 'Select everything'], ['Ctrl+I', 'Split'], ['Ctrl+D', 'Duplicate onto a new track'], ['Ctrl+L', 'Silence'], ['Ctrl+T', 'Trim'],
        ['Ctrl+S', 'Save project'], ['Ctrl+1 / Ctrl+3', 'Zoom in / out'], ['Ctrl+E / Ctrl+F', 'Zoom to the selection / fit everything'],
        ['← / →', 'Move the cursor (Shift for small steps)'],
      ] as [string, string][]).map(([a, b]) => h('tr', {}, h('td', {}, k(a)), h('td', {}, b))))),
    h('p', { class: 'small' }, 'WaveCraft is free and open source. ', h('a', { href: 'https://github.com/jconnolly84/wavecraft', target: '_blank', rel: 'noopener' }, 'See the code on GitHub'), '. Sound libraries it uses are listed in ', h('a', { href: './licences.txt', target: '_blank' }, 'licences.txt'), '.'),
  ], [{ label: 'Close', value: '', kind: 'primary' }], 'wide help');
}

// ================================================================================================
// Keyboard
function wireKeys() {
  addEventListener('keydown', e => {
    const tg = e.target as HTMLElement;
    const typing = tg.matches('input:not([type=range]):not([type=checkbox]), select, textarea');
    if (($('#dlg') as HTMLDialogElement).open) return;
    const k = e.key.toLowerCase(), c = e.ctrlKey || e.metaKey;
    if (c && k === 's') { e.preventDefault(); void saveNow(); return; }
    if (typing) return;
    if (c) {
      const map: Record<string, () => void> = {
        z: () => (e.shiftKey ? $('#btn-redo') : $('#btn-undo')).click(), y: () => $('#btn-redo').click(),
        x: () => cmd('cut'), c: () => cmd('copy'), v: () => cmd('paste'), a: () => doc.selectAll(),
        d: () => cmd('dup'), i: () => cmd('split'), l: () => cmd('silence'), t: () => cmd('trim'),
        '1': () => zoom('in'), '3': () => zoom('out'), e: () => zoom('sel'), f: () => zoom('fit'),
      };
      if (map[k]) { e.preventDefault(); map[k](); }
      return;
    }
    if (e.altKey) return;
    if (tg.matches('button, summary') && (e.key === ' ' || e.key === 'Enter')) return; // let the focused button work
    switch (e.key) {
      case ' ': e.preventDefault(); void togglePlay(); break;
      case 'r': case 'R': e.preventDefault(); void toggleRecord(); break;
      case 'Delete': case 'Backspace': e.preventDefault(); cmd('delete'); break;
      case 'Home': e.preventDefault(); goTo(0); break;
      case 'End': e.preventDefault(); goTo(doc.length); break;
      case 'l': case 'L': toggleLoop(); break;
      case 'Escape': stopAll(); break;
      case 'ArrowLeft': case 'ArrowRight': {
        if (tg.matches('input[type=range]')) return;
        e.preventDefault();
        const d = (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 0.1 : 1);
        const t = Math.max(0, (eng.playing ? eng.position() : doc.sel.t0) + d);
        goTo(t);
        break;
      }
    }
  });
}
