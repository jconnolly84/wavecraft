// The sounds used in a project. A sound (asset) is never changed: cutting, effects and recording
// always make new sounds, so undo just puts the old clip back.

import { newId } from './util';

export type Peaks = { bucket: number; min: Float32Array; max: Float32Array }[];
export type Asset = { id: string; sr: number; ch: Float32Array[]; length: number; peaks: Peaks; name?: string };

const store = new Map<string, Asset>();
const BASE = 64;

export function addAsset(ch: Float32Array[], sr: number, name?: string, id?: string): Asset {
  const a: Asset = { id: id || newId('a'), sr, ch, length: ch[0]?.length || 0, peaks: makePeaks(ch), name };
  store.set(a.id, a);
  return a;
}
export const getAsset = (id: string) => store.get(id);
export const allAssets = () => [...store.values()];
export function clearAssets() { store.clear(); bufCache.clear(); }
export function keepOnly(ids: Set<string>) { for (const id of [...store.keys()]) if (!ids.has(id)) { store.delete(id); bufCache.delete(id); } }
export const duration = (a: Asset) => a.length / a.sr;

export function makePeaks(ch: Float32Array[]): Peaks {
  const len = ch[0]?.length || 0;
  const levels: Peaks = [];
  let n = Math.ceil(len / BASE);
  let min = new Float32Array(n), max = new Float32Array(n);
  for (let b = 0; b < n; b++) {
    let lo = 0, hi = 0;
    const s0 = b * BASE, s1 = Math.min(len, s0 + BASE);
    for (const c of ch) for (let i = s0; i < s1; i++) { const v = c[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
    min[b] = lo; max[b] = hi;
  }
  levels.push({ bucket: BASE, min, max });
  let bucket = BASE;
  while (n > 4) {
    const m = Math.ceil(n / 4), mn = new Float32Array(m), mx = new Float32Array(m);
    for (let b = 0; b < m; b++) {
      let lo = 0, hi = 0;
      for (let k = b * 4; k < Math.min(n, b * 4 + 4); k++) { if (min[k] < lo) lo = min[k]; if (max[k] > hi) hi = max[k]; }
      mn[b] = lo; mx[b] = hi;
    }
    bucket *= 4; n = m; min = mn; max = mx;
    levels.push({ bucket, min, max });
  }
  return levels;
}

/** Lowest and highest sample between two sample positions (for drawing one pixel column). */
export function range(a: Asset, s0: number, s1: number): [number, number] {
  s0 = Math.max(0, Math.floor(s0)); s1 = Math.min(a.length, Math.ceil(s1));
  if (s1 <= s0) return [0, 0];
  let lo = 0, hi = 0;
  const span = s1 - s0;
  if (span < BASE * 2) {
    for (const c of a.ch) for (let i = s0; i < s1; i++) { const v = c[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
    return [lo, hi];
  }
  let lv = a.peaks[0];
  for (const l of a.peaks) if (l.bucket * 2 <= span) lv = l;
  const b0 = Math.floor(s0 / lv.bucket), b1 = Math.min(lv.min.length, Math.ceil(s1 / lv.bucket));
  for (let b = b0; b < b1; b++) { if (lv.min[b] < lo) lo = lv.min[b]; if (lv.max[b] > hi) hi = lv.max[b]; }
  return [lo, hi];
}

/** Copy of part of a sound, in seconds. */
export function slice(a: Asset, from: number, to: number): Float32Array[] {
  const s0 = Math.max(0, Math.round(from * a.sr)), s1 = Math.min(a.length, Math.round(to * a.sr));
  return a.ch.map(c => c.slice(s0, Math.max(s0, s1)));
}

// AudioBuffers for playback, made once per sound.
const bufCache = new Map<string, AudioBuffer>();
export function audioBuffer(ctx: BaseAudioContext, a: Asset): AudioBuffer {
  if (ctx instanceof AudioContext) { const b = bufCache.get(a.id); if (b) return b; }
  const b = ctx.createBuffer(a.ch.length, Math.max(1, a.length), a.sr);
  a.ch.forEach((c, i) => b.copyToChannel(c as Float32Array<ArrayBuffer>, i));
  if (ctx instanceof AudioContext) bufCache.set(a.id, b);
  return b;
}

// ---- WAV ----
export function encodeWav(ch: Float32Array[], sr: number, bits: 16 | 32 = 16): Blob {
  const n = ch[0]?.length || 0, nc = ch.length, bps = bits / 8;
  const buf = new ArrayBuffer(44 + n * nc * bps);
  const v = new DataView(buf);
  const w = (o: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * nc * bps, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, bits === 32 ? 3 : 1, true); v.setUint16(22, nc, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * nc * bps, true); v.setUint16(32, nc * bps, true); v.setUint16(34, bits, true);
  w(36, 'data'); v.setUint32(40, n * nc * bps, true);
  let o = 44;
  if (bits === 32) { for (let i = 0; i < n; i++) for (let c = 0; c < nc; c++) { v.setFloat32(o, ch[c][i], true); o += 4; } }
  else for (let i = 0; i < n; i++) for (let c = 0; c < nc; c++) {
    const s = Math.max(-1, Math.min(1, ch[c][i]));
    v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true); o += 2;
  }
  return new Blob([buf], { type: 'audio/wav' });
}

/** Read a PCM (16/24/32-bit) or float WAV exactly, without resampling. Returns null if it isn't one. */
export function decodeWav(buf: ArrayBuffer): { ch: Float32Array[]; sr: number } | null {
  const v = new DataView(buf);
  const tag = (o: number) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
  if (buf.byteLength < 44 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;
  let o = 12, fmt = 0, nc = 0, sr = 0, bits = 0;
  while (o + 8 <= buf.byteLength) {
    const id = tag(o), size = v.getUint32(o + 4, true), body = o + 8;
    if (id === 'fmt ') { fmt = v.getUint16(body, true); nc = v.getUint16(body + 2, true); sr = v.getUint32(body + 4, true); bits = v.getUint16(body + 14, true); if (fmt === 0xfffe) fmt = v.getUint16(body + 24, true); }
    else if (id === 'data') {
      if (!nc || (fmt !== 1 && fmt !== 3)) return null;
      const bps = bits / 8, n = Math.floor(Math.min(size, buf.byteLength - body) / (bps * nc));
      const ch = Array.from({ length: nc }, () => new Float32Array(n));
      let p = body;
      for (let i = 0; i < n; i++) for (let c = 0; c < nc; c++) {
        let s = 0;
        if (fmt === 3 && bits === 32) s = v.getFloat32(p, true);
        else if (bits === 16) s = v.getInt16(p, true) / 32768;
        else if (bits === 24) { const x = v.getUint8(p) | (v.getUint8(p + 1) << 8) | (v.getInt8(p + 2) << 16); s = x / 8388608; }
        else if (bits === 32) s = v.getInt32(p, true) / 2147483648;
        else if (bits === 8) s = (v.getUint8(p) - 128) / 128;
        ch[c][i] = s; p += bps;
      }
      return { ch, sr };
    }
    o = body + size + (size & 1);
  }
  return null;
}
