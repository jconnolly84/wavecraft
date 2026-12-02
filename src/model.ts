// The project: tracks holding clips (pieces of sounds placed on the timeline), the selection,
// undo/redo, and the editing commands (cut, copy, paste, silence, trim, split, effects).

import { getAsset, addAsset, slice, Asset } from './assets';
import { newId, dbToGain } from './util';

export type Clip = { id: string; asset: string; start: number; offset: number; dur: number; gain: number; fadeIn: number; fadeOut: number; name: string };
export type EnvPoint = { t: number; g: number };
export type Track = { id: string; name: string; colour: string; gain: number; pan: number; mute: boolean; solo: boolean; clips: Clip[]; env?: EnvPoint[] };
export type Project = { title: string; sr: number; tracks: Track[] };
export type Selection = { t0: number; t1: number; tracks: string[] };
export type ClipBoard = { len: number; tracks: Clip[][] };

export const TRACK_COLOURS = ['#2dd4bf', '#a78bfa', '#f59e0b', '#f472b6', '#60a5fa', '#a3e635', '#fb7185', '#facc15'];
const EPS = 1e-4;
export const clipEnd = (c: Clip) => c.start + c.dur;

export class Doc {
  project: Project = { title: 'My audio', sr: 48000, tracks: [] };
  sel: Selection = { t0: 0, t1: 0, tracks: [] };
  clipboard: ClipBoard | null = null;
  private undoStack: string[] = [];
  private redoStack: string[] = [];
  private last = '';
  private listeners = new Set<(why: string) => void>();
  changed = false;

  on(fn: (why: string) => void) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(why = 'change') { this.listeners.forEach(f => f(why)); }

  // ---- history ----
  reset(p: Project) {
    this.project = p;
    this.sel = { t0: 0, t1: 0, tracks: p.tracks[0] ? [p.tracks[0].id] : [] };
    this.undoStack = []; this.redoStack = [];
    this.last = JSON.stringify(p);
    this.emit('reset');
  }
  /** Call after every change: keeps an undo step and tells the screen. */
  commit(why = 'edit') {
    const now = JSON.stringify(this.project);
    if (now === this.last) { this.emit(why); return; }
    this.undoStack.push(this.last);
    if (this.undoStack.length > 100) this.undoStack.shift();
    this.redoStack = [];
    this.last = now;
    this.changed = true;
    this.emit(why);
  }
  get canUndo() { return this.undoStack.length > 0; }
  get canRedo() { return this.redoStack.length > 0; }
  undo() { if (!this.undoStack.length) return; this.redoStack.push(this.last); this.restore(this.undoStack.pop()!); }
  redo() { if (!this.redoStack.length) return; this.undoStack.push(this.last); this.restore(this.redoStack.pop()!); }
  private restore(s: string) {
    this.last = s; this.project = JSON.parse(s); this.changed = true;
    this.sel.tracks = this.sel.tracks.filter(id => this.track(id));
    this.emit('history');
  }
  usedAssets() { const s = new Set<string>(); for (const t of this.project.tracks) for (const c of t.clips) s.add(c.asset); return s; }
  /** Sounds still needed by undo/redo too (so undo after saving still works). */
  historyAssets() {
    const s = this.usedAssets();
    for (const j of [...this.undoStack, ...this.redoStack]) for (const m of j.matchAll(/"asset":"([^"]+)"/g)) s.add(m[1]);
    return s;
  }

  // ---- lookups ----
  track(id: string) { return this.project.tracks.find(t => t.id === id); }
  get length() { let e = 0; for (const t of this.project.tracks) for (const c of t.clips) e = Math.max(e, clipEnd(c)); return e; }
  get hasRange() { return this.sel.t1 - this.sel.t0 > EPS; }
  selTracks() { return this.project.tracks.filter(t => this.sel.tracks.includes(t.id)); }
  setSel(t0: number, t1: number, tracks?: string[]) {
    if (t1 < t0) [t0, t1] = [t1, t0];
    this.sel = { t0: Math.max(0, t0), t1: Math.max(0, t1), tracks: tracks ?? this.sel.tracks };
    this.emit('select');
  }
  selectAll() { this.setSel(0, this.length, this.project.tracks.map(t => t.id)); }

  // ---- tracks ----
  addTrack(name?: string, at?: number): Track {
    const n = this.project.tracks.length;
    const used = new Set(this.project.tracks.map(t => t.colour));
    const colour = TRACK_COLOURS.find(c => !used.has(c)) || TRACK_COLOURS[n % TRACK_COLOURS.length];
    const t: Track = { id: newId('t'), name: name || `Track ${n + 1}`, colour, gain: 0, pan: 0, mute: false, solo: false, clips: [] };
    if (at === undefined) this.project.tracks.push(t); else this.project.tracks.splice(at, 0, t);
    return t;
  }
  removeTrack(id: string) {
    this.project.tracks = this.project.tracks.filter(t => t.id !== id);
    this.sel.tracks = this.sel.tracks.filter(x => x !== id);
  }
  moveTrack(id: string, dir: -1 | 1) {
    const a = this.project.tracks, i = a.findIndex(t => t.id === id), j = i + dir;
    if (i < 0 || j < 0 || j >= a.length) return;
    [a[i], a[j]] = [a[j], a[i]];
  }

  // ---- clips ----
  newClip(asset: Asset, start: number, name?: string): Clip {
    return { id: newId('c'), asset: asset.id, start, offset: 0, dur: asset.length / asset.sr, gain: 1, fadeIn: 0, fadeOut: 0, name: name || asset.name || 'Clip' };
  }
}

// ---- clip editing (plain functions on a track) -------------------------------------------------
function piece(c: Clip, from: number, to: number): Clip {
  // The part of clip c between timeline times from..to (fades kept only where they still apply).
  const s = Math.max(c.start, from), e = Math.min(clipEnd(c), to);
  return {
    ...c, id: newId('c'), start: s, offset: c.offset + (s - c.start), dur: e - s,
    fadeIn: s - c.start < EPS ? Math.min(c.fadeIn, e - s) : 0,
    fadeOut: clipEnd(c) - e < EPS ? Math.min(c.fadeOut, e - s) : 0,
  };
}

export function splitAt(t: Track, at: number) {
  const out: Clip[] = [];
  for (const c of t.clips) {
    if (at > c.start + EPS && at < clipEnd(c) - EPS) out.push(piece(c, c.start, at), piece(c, at, clipEnd(c)));
    else out.push(c);
  }
  t.clips = out;
}

/** Remove a time range from a track. close=true moves everything after it left (like Delete). */
export function removeRange(t: Track, a: number, b: number, close: boolean) {
  if (b - a < EPS) return;
  const out: Clip[] = [];
  for (const c of t.clips) {
    const e = clipEnd(c);
    if (e <= a + EPS || c.start >= b - EPS) out.push(c);
    else {
      if (c.start < a - EPS) out.push(piece(c, c.start, a));
      if (e > b + EPS) out.push(piece(c, b, e));
    }
  }
  if (close) for (const c of out) if (c.start >= b - EPS) c.start -= b - a;
  t.clips = out.filter(c => c.dur > EPS).sort((x, y) => x.start - y.start);
}

/** Copies of the clip pieces between a and b, with start times measured from a. */
export function extractRange(t: Track, a: number, b: number): Clip[] {
  const out: Clip[] = [];
  for (const c of t.clips) if (clipEnd(c) > a + EPS && c.start < b - EPS) { const p = piece(c, a, b); p.start -= a; out.push(p); }
  return out;
}

/** Insert clips at time `at`, pushing later audio right by len (like Paste). */
export function insertAt(t: Track, at: number, clips: Clip[], len: number) {
  splitAt(t, at);
  for (const c of t.clips) if (c.start >= at - EPS) c.start += len;
  for (const c of clips) t.clips.push({ ...c, id: newId('c'), start: c.start + at });
  t.clips.sort((x, y) => x.start - y.start);
}

/** Put clips onto a track, replacing whatever was under them. */
export function placeOver(t: Track, clips: Clip[]) {
  for (const c of clips) removeRange(t, c.start, clipEnd(c), false);
  t.clips.push(...clips);
  t.clips.sort((x, y) => x.start - y.start);
}

/**
 * Apply a sound change to the part of a track between a and b. fn gets the audio of each clip piece
 * and returns the new audio (it may be longer or shorter; later clips move to make room).
 */
export async function processRange(t: Track, a: number, b: number, fn: (ch: Float32Array[], sr: number) => Promise<Float32Array[]> | Float32Array[]): Promise<number> {
  splitAt(t, a); splitAt(t, b);
  let shift = 0, done = 0;
  const clips = [...t.clips].sort((x, y) => x.start - y.start);
  for (const c of clips) {
    if (shift) c.start += shift;
    const inside = c.start - shift >= a - EPS && clipEnd(c) - shift <= b + EPS;
    if (!inside) continue;
    const src = getAsset(c.asset);
    if (!src) continue;
    const ch = slice(src, c.offset, c.offset + c.dur);
    if (c.gain !== 1) for (const x of ch) for (let i = 0; i < x.length; i++) x[i] *= c.gain;
    const outCh = await fn(ch, src.sr);
    const na = addAsset(outCh, src.sr, c.name);
    const newDur = na.length / na.sr;
    const delta = newDur - c.dur;
    Object.assign(c, { asset: na.id, offset: 0, dur: newDur, gain: 1, fadeIn: Math.min(c.fadeIn, newDur), fadeOut: Math.min(c.fadeOut, newDur) });
    if (Math.abs(delta) > EPS) shift += delta;
    done++;
  }
  t.clips = clips.filter(c => c.dur > EPS);
  return done;
}

export const trackGain = (t: Track) => (t.mute ? 0 : dbToGain(t.gain));
