// Saving and opening projects (.wavecraft = a zip of project.json + the sounds as WAV files),
// exporting MP3/WAV, and the recovery copy kept in the browser.

import JSZip from 'jszip';
import { Doc, Project } from './model';
import { addAsset, allAssets, clearAssets, decodeWav, encodeWav, getAsset } from './assets';
import { tick } from './util';

const FORMAT = 'wavecraft-project', VERSION = 1;

export async function saveProject(doc: Doc): Promise<Blob> {
  const zip = new JSZip();
  const used = doc.usedAssets();
  zip.file('project.json', JSON.stringify({ format: FORMAT, version: VERSION, ...doc.project }, null, 1));
  for (const id of used) { const a = getAsset(id); if (a) zip.file(`audio/${id}.wav`, encodeWav(a.ch, a.sr, 16)); }
  zip.file('README.txt', 'This is a WaveCraft project. Open it in WaveCraft (https://jconnolly84.github.io/wavecraft/) with New / open > Open my project.\nThe audio folder holds the sounds as WAV files.\n');
  return zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 3 } });
}

export async function readProject(file: Blob): Promise<Project> {
  const zip = await JSZip.loadAsync(file);
  const pj = zip.file('project.json');
  if (!pj) throw new Error('This is not a WaveCraft project (project.json is missing).');
  const p = JSON.parse(await pj.async('string'));
  if (p.format !== FORMAT) throw new Error('This is not a WaveCraft project.');
  clearAssets();
  const ids = new Set<string>();
  for (const t of p.tracks || []) for (const c of t.clips || []) ids.add(c.asset);
  for (const id of ids) {
    const f = zip.file(`audio/${id}.wav`);
    if (!f) continue;
    const w = decodeWav(await f.async('arraybuffer'));
    if (w) addAsset(w.ch, w.sr, undefined, id);
    await tick();
  }
  for (const t of p.tracks) t.clips = t.clips.filter((c: any) => getAsset(c.asset));
  return { title: p.title || 'My audio', sr: p.sr || 48000, tracks: p.tracks || [] };
}

/** Turn a mix into an MP3 (in small steps so the page keeps responding). */
export async function encodeMp3(ch: Float32Array[], sr: number, kbps = 192, onProgress?: (f: number) => void): Promise<Blob> {
  const { Mp3Encoder } = await import('@breezystack/lamejs');
  const stereo = ch.length > 1;
  const enc = new Mp3Encoder(stereo ? 2 : 1, sr, kbps);
  const toI16 = (x: Float32Array) => { const o = new Int16Array(x.length); for (let i = 0; i < x.length; i++) { const s = Math.max(-1, Math.min(1, x[i])); o[i] = s < 0 ? s * 0x8000 : s * 0x7fff; } return o; };
  const L = toI16(ch[0]), R = stereo ? toI16(ch[1]) : undefined;
  const parts: BlobPart[] = [];
  const block = 1152 * 40;
  for (let i = 0; i < L.length; i += block) {
    const b = enc.encodeBuffer(L.subarray(i, i + block), R?.subarray(i, i + block));
    if (b.length) parts.push(b.slice());
    if ((i / block) % 20 === 0) { onProgress?.(i / L.length); await tick(); }
  }
  const f = enc.flush(); if (f.length) parts.push(f.slice());
  return new Blob(parts, { type: 'audio/mpeg' });
}

// ---- recovery copy (IndexedDB) ----
let dbp: Promise<IDBDatabase> | null = null;
function db() {
  dbp ??= new Promise((res, rej) => {
    const r = indexedDB.open('wavecraft', 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('recovery'); r.result.createObjectStore('assets'); };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  return dbp;
}
async function tx<T = any>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest | void): Promise<T> {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode), s = t.objectStore(store);
    const r = fn(s);
    t.oncomplete = () => res(r ? (r as IDBRequest).result : undefined);
    t.onerror = () => rej(t.error);
  });
}
const savedAssets = new Set<string>();
export async function writeRecovery(doc: Doc) {
  const keep = doc.historyAssets();
  for (const id of doc.usedAssets()) {
    if (savedAssets.has(id)) continue;
    const a = getAsset(id); if (!a) continue;
    await tx('assets', 'readwrite', s => s.put({ sr: a.sr, ch: a.ch, name: a.name }, id));
    savedAssets.add(id);
  }
  await tx('recovery', 'readwrite', s => s.put({ project: doc.project, savedAt: Date.now() }, 'last'));
  // Tidy: sounds no longer used anywhere.
  const keys: string[] = await tx('assets', 'readonly', s => s.getAllKeys());
  const old = keys.filter(k => !keep.has(k));
  if (old.length) await tx('assets', 'readwrite', s => { old.forEach(k => { s.delete(k); savedAssets.delete(k); }); });
}
export async function recoveryInfo(): Promise<{ title: string; savedAt: number; tracks: number } | null> {
  try { const r = await tx('recovery', 'readonly', s => s.get('last')); return r ? { title: r.project.title, savedAt: r.savedAt, tracks: r.project.tracks.length } : null; } catch { return null; }
}
export async function readRecovery(): Promise<Project | null> {
  const r = await tx('recovery', 'readonly', s => s.get('last'));
  if (!r) return null;
  clearAssets(); savedAssets.clear();
  const p: Project = r.project;
  for (const t of p.tracks) for (const c of t.clips) {
    if (getAsset(c.asset)) continue;
    const a = await tx('assets', 'readonly', s => s.get(c.asset));
    if (a) { addAsset(a.ch, a.sr, a.name, c.asset); savedAssets.add(c.asset); }
  }
  for (const t of p.tracks) t.clips = t.clips.filter(c => getAsset(c.asset));
  return p;
}
export async function clearRecovery() { await tx('recovery', 'readwrite', s => s.clear()); await tx('assets', 'readwrite', s => s.clear()); savedAssets.clear(); }
export const knownAssets = () => allAssets().length;
