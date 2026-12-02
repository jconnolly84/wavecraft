// Effects and generators. Each one takes the audio of a piece of a clip and returns new audio.
// Everything runs on the student's own computer.

export type Param = { id: string; label: string; min?: number; max?: number; step?: number; value: number | string; unit?: string; options?: [string, string][] };
export type FxContext = { length: number };
export type Effect = {
  id: string; name: string; group: string; tip: string; params: Param[];
  changesLength?: boolean;
  run: (ch: Float32Array[], sr: number, p: Record<string, any>) => Promise<Float32Array[]> | Float32Array[];
};
export type Generator = { id: string; name: string; tip: string; params: Param[]; make: (sr: number, len: number, p: Record<string, any>) => Float32Array[] };

const db = (d: number) => Math.pow(10, d / 20);
const peakOf = (ch: Float32Array[]) => { let m = 0; for (const c of ch) for (let i = 0; i < c.length; i++) { const v = Math.abs(c[i]); if (v > m) m = v; } return m; };
const scale = (ch: Float32Array[], g: number) => { for (const c of ch) for (let i = 0; i < c.length; i++) c[i] *= g; return ch; };
const copy = (ch: Float32Array[]) => ch.map(c => c.slice());
const toPeak = (ch: Float32Array[], target: number) => { const p = peakOf(ch); return p > 1e-6 ? scale(ch, target / p) : ch; };

/** Run audio through Web Audio nodes faster than real time. */
async function offline(ch: Float32Array[], sr: number, build: (ctx: OfflineAudioContext, src: AudioNode) => AudioNode, tail = 0): Promise<Float32Array[]> {
  const len = ch[0].length + Math.round(tail * sr);
  if (len < 1) return copy(ch);
  const ctx = new OfflineAudioContext(ch.length, len, sr);
  const b = ctx.createBuffer(ch.length, Math.max(1, ch[0].length), sr);
  ch.forEach((c, i) => b.copyToChannel(c as Float32Array<ArrayBuffer>, i));
  const s = ctx.createBufferSource(); s.buffer = b;
  build(ctx, s).connect(ctx.destination);
  s.start();
  const out = await ctx.startRendering();
  return ch.map((_, i) => out.getChannelData(i).slice(0, ch[0].length + Math.round(tail * sr)));
}
function filters(ctx: BaseAudioContext, src: AudioNode, list: [BiquadFilterType, number, number?, number?][]): AudioNode {
  let n = src;
  for (const [type, f, q, gain] of list) { const b = ctx.createBiquadFilter(); b.type = type; b.frequency.value = f; if (q !== undefined) b.Q.value = q; if (gain !== undefined) b.gain.value = gain; n.connect(b); n = b; }
  return n;
}

// ---- FFT (radix 2) ----
const fftCache = new Map<number, { rev: Uint32Array; cos: Float64Array; sin: Float64Array }>();
function fftTables(n: number) {
  let t = fftCache.get(n);
  if (t) return t;
  const bits = Math.log2(n), rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) { let r = 0; for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b); rev[i] = r; }
  const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos((2 * Math.PI * i) / n); sin[i] = -Math.sin((2 * Math.PI * i) / n); }
  t = { rev, cos, sin }; fftCache.set(n, t);
  return t;
}
function fft(re: Float64Array, im: Float64Array, inverse = false) {
  const n = re.length, { rev, cos, sin } = fftTables(n);
  for (let i = 0; i < n; i++) { const j = rev[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
  for (let size = 2; size <= n; size *= 2) {
    const half = size / 2, step = n / size;
    for (let i = 0; i < n; i += size) for (let j = 0; j < half; j++) {
      const k = j * step, wr = cos[k], wi = inverse ? -sin[k] : sin[k];
      const a = i + j, b = a + half;
      const xr = re[b] * wr - im[b] * wi, xi = re[b] * wi + im[b] * wr;
      re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}
const N_FFT = 2048, HOP = 512;
const hann = (() => { const w = new Float64Array(N_FFT); for (let i = 0; i < N_FFT; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N_FFT); return w; })();

// ---- noise reduction ----
let noiseProfile: Float64Array | null = null;
export const hasNoiseProfile = () => !!noiseProfile;
export function learnNoise(ch: Float32Array[]) {
  const n = ch[0].length;
  const mono = new Float32Array(n);
  for (const c of ch) for (let i = 0; i < n; i++) mono[i] += c[i] / ch.length;
  const prof = new Float64Array(N_FFT / 2 + 1);
  const re = new Float64Array(N_FFT), im = new Float64Array(N_FFT);
  let frames = 0;
  for (let s = 0; s + N_FFT <= n || frames === 0; s += HOP) {
    re.fill(0); im.fill(0);
    for (let i = 0; i < N_FFT; i++) re[i] = (mono[s + i] || 0) * hann[i];
    fft(re, im);
    for (let k = 0; k <= N_FFT / 2; k++) prof[k] += Math.hypot(re[k], im[k]);
    frames++;
    if (s + N_FFT > n) break;
  }
  for (let k = 0; k < prof.length; k++) prof[k] /= frames;
  noiseProfile = prof;
  return frames;
}
function denoise(ch: Float32Array[], amountDb: number, sensitivity: number): Float32Array[] {
  const prof = noiseProfile!;
  const floor = db(-amountDb), bins = N_FFT / 2 + 1;
  return ch.map(x => {
    const n = x.length, out = new Float32Array(n + N_FFT);
    const re = new Float64Array(N_FFT), im = new Float64Array(N_FFT);
    const g = new Float64Array(bins), prevG = new Float64Array(bins).fill(1), gs = new Float64Array(bins);
    for (let s = -N_FFT + HOP; s < n; s += HOP) {
      for (let i = 0; i < N_FFT; i++) { const j = s + i; re[i] = (j >= 0 && j < n ? x[j] : 0) * hann[i]; im[i] = 0; }
      fft(re, im);
      for (let k = 0; k < bins; k++) g[k] = Math.hypot(re[k], im[k]) > prof[k] * sensitivity ? 1 : floor;
      for (let k = 0; k < bins; k++) {
        const a = g[Math.max(0, k - 1)], b = g[k], c = g[Math.min(bins - 1, k + 1)];
        let v = (a + 2 * b + c) / 4;
        v = Math.max(v, prevG[k] * 0.7); // let quiet endings fade instead of cutting off
        gs[k] = v; prevG[k] = v;
      }
      for (let k = 0; k < bins; k++) { re[k] *= gs[k]; im[k] *= gs[k]; if (k > 0 && k < N_FFT / 2) { re[N_FFT - k] *= gs[k]; im[N_FFT - k] *= gs[k]; } }
      fft(re, im, true);
      for (let i = 0; i < N_FFT; i++) { const j = s + i; if (j >= 0 && j < n) out[j] += (re[i] * hann[i]) / 1.5; }
    }
    return out.slice(0, n);
  });
}

// ---- time stretch (WSOLA) and resampling ----
export function resample(ch: Float32Array[], ratio: number): Float32Array[] {
  // ratio > 1 = faster/shorter.
  const n = ch[0].length, m = Math.max(1, Math.round(n / ratio));
  return ch.map(x => {
    const o = new Float32Array(m);
    for (let i = 0; i < m; i++) { const p = i * ratio, a = Math.floor(p), f = p - a; o[i] = (x[a] || 0) * (1 - f) + (x[a + 1] || 0) * f; }
    return o;
  });
}
export function stretch(ch: Float32Array[], sr: number, factor: number): Float32Array[] {
  // factor > 1 = longer (slower), same pitch.
  const n = ch[0].length;
  const N = Math.round(sr * 0.05) & ~1, hopOut = N / 2, hopIn = hopOut / factor, search = Math.round(sr * 0.012), L = N / 2;
  const outLen = Math.max(1, Math.round(n * factor));
  const w = new Float32Array(N); for (let i = 0; i < N; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
  const mono = new Float32Array(n); for (const c of ch) for (let i = 0; i < n; i++) mono[i] += c[i];
  const out = ch.map(() => new Float32Array(outLen + N)), norm = new Float32Array(outLen + N);
  let prev = 0;
  for (let k = 0; ; k++) {
    const op = k * hopOut;
    if (op >= outLen) break;
    let best = Math.round(k * hopIn);
    if (k > 0) {
      const target = prev + hopOut;
      let bestScore = -Infinity, centre = best;
      for (let d = -search; d <= search; d += 4) {
        const p = centre + d;
        if (p < 0 || p + L >= n || target + L >= n) continue;
        let sc = 0;
        for (let i = 0; i < L; i += 4) sc += mono[target + i] * mono[p + i];
        if (sc > bestScore) { bestScore = sc; best = p; }
      }
    }
    best = Math.max(0, Math.min(best, n - 1));
    for (let c = 0; c < ch.length; c++) { const x = ch[c], o = out[c]; for (let i = 0; i < N; i++) { const j = best + i; if (j < n) o[op + i] += x[j] * w[i]; } }
    for (let i = 0; i < N; i++) norm[op + i] += w[i];
    prev = best;
  }
  return out.map(o => { const r = new Float32Array(outLen); for (let i = 0; i < outLen; i++) r[i] = norm[i] > 0.05 ? o[i] / norm[i] : o[i]; return r; });
}
const pitch = (ch: Float32Array[], sr: number, semis: number) => { const r = Math.pow(2, semis / 12); const s = resample(stretch(ch, sr, r), r); return s.map(x => { const o = new Float32Array(ch[0].length); o.set(x.subarray(0, o.length)); return o; }); };

// ---- echo / reverb ----
function echo(ch: Float32Array[], sr: number, delayMs: number, fb: number, wet: number) {
  const D = Math.max(1, Math.round((delayMs / 1000) * sr));
  return ch.map(x => {
    const y = new Float32Array(x.length);
    for (let i = 0; i < x.length; i++) y[i] = x[i] + (i >= D ? fb * y[i - D] : 0);
    const o = new Float32Array(x.length);
    for (let i = 0; i < x.length; i++) o[i] = x[i] + wet * (y[i] - x[i]);
    return o;
  });
}
function impulse(ctx: BaseAudioContext, seconds: number, pre: number) {
  const sr = ctx.sampleRate, len = Math.round((seconds + pre) * sr), b = ctx.createBuffer(2, len, sr);
  for (let c = 0; c < 2; c++) {
    const d = b.getChannelData(c);
    let seed = 1234 + c * 999;
    for (let i = Math.round(pre * sr); i < len; i++) {
      seed = (seed * 16807) % 2147483647;
      const t = (i / sr - pre) / seconds;
      d[i] = ((seed / 2147483647) * 2 - 1) * Math.pow(1 - t, 3) * Math.exp(-t * 3);
    }
  }
  return b;
}
async function reverb(ch: Float32Array[], sr: number, room: string, wet: number) {
  const [secs, pre] = room === 'church' ? [3.6, 0.04] : room === 'hall' ? [2, 0.025] : [0.7, 0.01];
  const peak = peakOf(ch);
  const wetCh = await offline(ch, sr, (ctx, src) => { const cv = ctx.createConvolver(); cv.buffer = impulse(ctx, secs, pre); src.connect(cv); return cv; });
  const out = ch.map((x, c) => { const o = new Float32Array(x.length); const w = wetCh[c] || wetCh[0]; for (let i = 0; i < x.length; i++) o[i] = x[i] * (1 - wet * 0.5) + w[i] * wet; return o; });
  return peakOf(out) > Math.max(peak, 0.98) ? toPeak(out, Math.max(peak, 0.98)) : out;
}

// ---- voice effects ----
const drive = (ch: Float32Array[], k: number) => ch.map(x => { const o = new Float32Array(x.length), n = Math.tanh(k); for (let i = 0; i < x.length; i++) o[i] = Math.tanh(k * x[i]) / n; return o; });
function robot(ch: Float32Array[], sr: number, f: number) {
  const D = Math.round(0.006 * sr);
  return ch.map(x => {
    const o = new Float32Array(x.length);
    for (let i = 0; i < x.length; i++) { const r = x[i] * Math.sin((2 * Math.PI * f * i) / sr); o[i] = r + (i >= D ? 0.55 * o[i - D] : 0); }
    return o;
  });
}
function underwater(ch: Float32Array[], sr: number) {
  const base = 0.006 * sr, depth = 0.003 * sr, f = 1.6;
  return ch.map(x => {
    const o = new Float32Array(x.length);
    for (let i = 0; i < x.length; i++) { const d = base + depth * Math.sin((2 * Math.PI * f * i) / sr), p = i - d, a = Math.floor(p), fr = p - a; o[i] = a >= 0 ? (x[a] || 0) * (1 - fr) + (x[a + 1] || 0) * fr : 0; }
    return o;
  });
}

// ---- shorten silences ----
function shortenSilence(ch: Float32Array[], sr: number, thrDb: number, minS: number, keepS: number) {
  const n = ch[0].length, win = Math.round(sr * 0.01), thr = db(thrDb);
  const quiet: boolean[] = [];
  for (let s = 0; s < n; s += win) {
    let sum = 0, cnt = 0;
    for (const c of ch) for (let i = s; i < Math.min(n, s + win); i++) { sum += c[i] * c[i]; cnt++; }
    quiet.push(Math.sqrt(sum / Math.max(1, cnt)) < thr);
  }
  const keep: [number, number][] = []; // sample ranges to keep
  let pos = 0, i = 0;
  const minW = Math.round(minS / 0.01), keepHalf = Math.round((keepS / 2) * sr);
  while (i < quiet.length) {
    if (!quiet[i]) { i++; continue; }
    let j = i; while (j < quiet.length && quiet[j]) j++;
    if (j - i >= minW) {
      const a = i * win, b = Math.min(n, j * win);
      keep.push([pos, a + keepHalf]); pos = b - keepHalf;
    }
    i = j;
  }
  keep.push([pos, n]);
  const fade = Math.round(sr * 0.005);
  const total = keep.reduce((s, [a, b]) => s + Math.max(0, b - a), 0);
  return ch.map(x => {
    const o = new Float32Array(total); let w = 0;
    for (const [a, b] of keep) {
      const len = Math.max(0, b - a);
      for (let k = 0; k < len; k++) { let v = x[a + k]; if (k < fade && a > 0) v *= k / fade; if (len - k < fade && b < n) v *= (len - k) / fade; o[w + k] = v; }
      w += len;
    }
    return o;
  });
}

// ---- the list shown in the Effects panel ----
export const GROUPS = ['Volume', 'Clean up', 'Change', 'Echo and space', 'Voice effects', 'EQ'];
export const EFFECTS: Effect[] = [
  { id: 'amplify', name: 'Amplify', group: 'Volume', tip: 'Make it louder or quieter', params: [{ id: 'db', label: 'Change', min: -24, max: 24, step: 0.5, value: 3, unit: 'dB' }],
    run: (ch, _sr, p) => scale(copy(ch), db(p.db)) },
  { id: 'normalise', name: 'Normalise', group: 'Volume', tip: 'Make the loudest part just below the maximum, so it is as loud as it can be without crackling', params: [{ id: 'peak', label: 'Loudest part', min: -12, max: 0, step: 0.5, value: -1, unit: 'dB' }],
    run: (ch, _sr, p) => { const o = ch.map(x => { let m = 0; for (let i = 0; i < x.length; i++) m += x[i]; m /= Math.max(1, x.length); return x.map(v => v - m); }); return toPeak(o, db(p.peak)); } },
  { id: 'fadein', name: 'Fade in', group: 'Volume', tip: 'Start silent and get louder across the selection', params: [],
    run: ch => ch.map(x => { const n = x.length; return x.map((v, i) => v * Math.sin((Math.PI / 2) * (i / Math.max(1, n - 1)))); }) },
  { id: 'fadeout', name: 'Fade out', group: 'Volume', tip: 'Get quieter until silent across the selection', params: [],
    run: ch => ch.map(x => { const n = x.length; return x.map((v, i) => v * Math.cos((Math.PI / 2) * (i / Math.max(1, n - 1)))); }) },
  { id: 'compress', name: 'Even out the volume', group: 'Volume', tip: 'Compressor: brings loud and quiet parts closer together, so a voice is easier to hear', params: [{ id: 'amount', label: 'Amount', value: 'medium', options: [['gentle', 'Gentle'], ['medium', 'Medium'], ['strong', 'Strong']] }],
    run: async (ch, sr, p) => {
      const [thr, ratio] = p.amount === 'gentle' ? [-18, 2] : p.amount === 'strong' ? [-32, 8] : [-24, 4];
      const peak = peakOf(ch);
      const o = await offline(ch, sr, (ctx, src) => { const c = ctx.createDynamicsCompressor(); c.threshold.value = thr; c.ratio.value = ratio; c.knee.value = 8; c.attack.value = 0.004; c.release.value = 0.2; src.connect(c); return c; });
      return toPeak(o, Math.min(0.89, Math.max(peak, 0.5)));
    } },
  { id: 'noise', name: 'Noise reduction', group: 'Clean up', tip: 'Removes steady background noise (hum, hiss, fans). First select a second or two of just the noise and click “Learn the noise”', params: [{ id: 'amount', label: 'Reduce by', min: 3, max: 30, step: 1, value: 12, unit: 'dB' }, { id: 'sens', label: 'Sensitivity', min: 1, max: 6, step: 0.5, value: 2.5 }],
    run: (ch, _sr, p) => { if (!noiseProfile) throw new Error('First select a second or two of just the background noise and click “Learn the noise”.'); return denoise(ch, p.amount, p.sens); } },
  { id: 'rumble', name: 'Remove rumble', group: 'Clean up', tip: 'Takes out low rumbles (desk knocks, traffic, wind) below the voice', params: [{ id: 'f', label: 'Below', min: 40, max: 200, step: 10, value: 80, unit: 'Hz' }],
    run: (ch, sr, p) => offline(ch, sr, (ctx, src) => filters(ctx, src, [['highpass', p.f, 0.707], ['highpass', p.f, 0.707]])) },
  { id: 'silences', name: 'Shorten long silences', group: 'Clean up', tip: 'Makes long pauses shorter', changesLength: true, params: [{ id: 'thr', label: 'Quieter than', min: -60, max: -20, step: 1, value: -40, unit: 'dB' }, { id: 'min', label: 'Pauses longer than', min: 0.3, max: 5, step: 0.1, value: 1, unit: 's' }, { id: 'keep', label: 'Shorten them to', min: 0.1, max: 2, step: 0.05, value: 0.4, unit: 's' }],
    run: (ch, sr, p) => shortenSilence(ch, sr, p.thr, p.min, p.keep) },
  { id: 'speed', name: 'Speed', group: 'Change', tip: 'Faster or slower, like a record: the pitch changes too', changesLength: true, params: [{ id: 'pct', label: 'Speed', min: 25, max: 300, step: 5, value: 125, unit: '%' }],
    run: (ch, _sr, p) => resample(ch, p.pct / 100) },
  { id: 'tempo', name: 'Tempo', group: 'Change', tip: 'Faster or slower without changing the pitch', changesLength: true, params: [{ id: 'pct', label: 'Speed', min: 50, max: 200, step: 5, value: 110, unit: '%' }],
    run: (ch, sr, p) => stretch(ch, sr, 100 / p.pct) },
  { id: 'pitch', name: 'Pitch', group: 'Change', tip: 'Higher or lower without changing the length', params: [{ id: 'semis', label: 'Semitones', min: -12, max: 12, step: 1, value: 3 }],
    run: (ch, sr, p) => (p.semis ? pitch(ch, sr, p.semis) : copy(ch)) },
  { id: 'reverse', name: 'Reverse', group: 'Change', tip: 'Play it backwards', params: [], run: ch => ch.map(x => x.slice().reverse()) },
  { id: 'echo', name: 'Echo', group: 'Echo and space', tip: 'Repeats that fade away', params: [{ id: 'ms', label: 'Gap', min: 50, max: 1500, step: 10, value: 350, unit: 'ms' }, { id: 'fb', label: 'Repeats', min: 0.1, max: 0.9, step: 0.05, value: 0.45 }, { id: 'wet', label: 'Echo volume', min: 0.1, max: 1, step: 0.05, value: 0.6 }],
    run: (ch, sr, p) => echo(ch, sr, p.ms, p.fb, p.wet) },
  { id: 'reverb', name: 'Reverb', group: 'Echo and space', tip: 'Sounds like it was recorded in a bigger space', params: [{ id: 'room', label: 'Space', value: 'room', options: [['room', 'Room'], ['hall', 'Hall'], ['church', 'Church']] }, { id: 'wet', label: 'Amount', min: 0.05, max: 1, step: 0.05, value: 0.35 }],
    run: (ch, sr, p) => reverb(ch, sr, p.room, p.wet) },
  { id: 'robot', name: 'Robot', group: 'Voice effects', tip: 'A metallic robot voice', params: [{ id: 'f', label: 'Buzz', min: 20, max: 150, step: 5, value: 50, unit: 'Hz' }],
    run: (ch, sr, p) => toPeak(robot(ch, sr, p.f), Math.max(0.3, peakOf(ch))) },
  { id: 'telephone', name: 'Telephone', group: 'Voice effects', tip: 'Sounds like a phone call', params: [],
    run: async (ch, sr) => toPeak(drive(await offline(ch, sr, (ctx, src) => filters(ctx, src, [['highpass', 400, 0.7], ['highpass', 400, 0.7], ['lowpass', 3000, 0.7], ['lowpass', 3000, 0.7]])), 2.2), Math.max(0.3, peakOf(ch))) },
  { id: 'megaphone', name: 'Megaphone', group: 'Voice effects', tip: 'Loud and crackly, like a loudhailer', params: [],
    run: async (ch, sr) => toPeak(drive(await offline(ch, sr, (ctx, src) => filters(ctx, src, [['highpass', 600, 0.8], ['lowpass', 4000, 0.8], ['peaking', 1600, 1, 8]])), 5), Math.max(0.3, peakOf(ch))) },
  { id: 'chipmunk', name: 'Chipmunk', group: 'Voice effects', tip: 'A high, squeaky voice (same length)', params: [{ id: 'semis', label: 'Higher by', min: 3, max: 12, step: 1, value: 7, unit: 'semitones' }],
    run: (ch, sr, p) => pitch(ch, sr, p.semis) },
  { id: 'deep', name: 'Deep voice', group: 'Voice effects', tip: 'A deep, low voice (same length)', params: [{ id: 'semis', label: 'Lower by', min: 2, max: 12, step: 1, value: 5, unit: 'semitones' }],
    run: (ch, sr, p) => pitch(ch, sr, -p.semis) },
  { id: 'underwater', name: 'Underwater', group: 'Voice effects', tip: 'Muffled and wobbly', params: [],
    run: async (ch, sr) => toPeak(underwater(await offline(ch, sr, (ctx, src) => filters(ctx, src, [['lowpass', 550, 1], ['lowpass', 550, 0.7]])), sr), Math.max(0.3, peakOf(ch))) },
  { id: 'eq', name: 'Bass, middle and treble', group: 'EQ', tip: 'Turn the low, middle and high sounds up or down', params: [{ id: 'bass', label: 'Bass', min: -15, max: 15, step: 1, value: 4, unit: 'dB' }, { id: 'mid', label: 'Middle', min: -15, max: 15, step: 1, value: 0, unit: 'dB' }, { id: 'treble', label: 'Treble', min: -15, max: 15, step: 1, value: 2, unit: 'dB' }],
    run: (ch, sr, p) => offline(ch, sr, (ctx, src) => filters(ctx, src, [['lowshelf', 200, undefined, p.bass], ['peaking', 1000, 0.8, p.mid], ['highshelf', 4000, undefined, p.treble]])) },
];

export const GENERATORS: Generator[] = [
  { id: 'silence', name: 'Silence', tip: 'A gap of silence', params: [{ id: 'len', label: 'Length', min: 0.1, max: 30, step: 0.1, value: 2, unit: 's' }],
    make: (sr, len) => [new Float32Array(Math.round(len * sr))] },
  { id: 'tone', name: 'Tone', tip: 'A steady note', params: [{ id: 'f', label: 'Pitch', min: 40, max: 4000, step: 10, value: 440, unit: 'Hz' }, { id: 'wave', label: 'Sound', value: 'sine', options: [['sine', 'Smooth'], ['square', 'Buzzy'], ['saw', 'Bright']] }, { id: 'vol', label: 'Volume', min: -36, max: 0, step: 1, value: -12, unit: 'dB' }, { id: 'len', label: 'Length', min: 0.1, max: 30, step: 0.1, value: 2, unit: 's' }],
    make: (sr, len, p) => {
      const n = Math.round(len * sr), o = new Float32Array(n), a = db(p.vol), fade = Math.round(sr * 0.01);
      for (let i = 0; i < n; i++) {
        const ph = (p.f * i) / sr % 1;
        let v = p.wave === 'square' ? (ph < 0.5 ? 1 : -1) * 0.7 : p.wave === 'saw' ? (ph * 2 - 1) * 0.7 : Math.sin(2 * Math.PI * ph);
        if (i < fade) v *= i / fade; if (n - i < fade) v *= (n - i) / fade;
        o[i] = v * a;
      }
      return [o];
    } },
  { id: 'beep', name: 'Beep (bleep out a word)', tip: 'A 1000 Hz beep. Select the word first: the beep replaces it', params: [{ id: 'vol', label: 'Volume', min: -36, max: 0, step: 1, value: -10, unit: 'dB' }, { id: 'len', label: 'Length (if nothing is selected)', min: 0.1, max: 5, step: 0.1, value: 0.6, unit: 's' }],
    make: (sr, len, p) => { const n = Math.round(len * sr), o = new Float32Array(n), a = db(p.vol), fade = Math.round(sr * 0.005); for (let i = 0; i < n; i++) { let v = Math.sin((2 * Math.PI * 1000 * i) / sr); if (i < fade) v *= i / fade; if (n - i < fade) v *= (n - i) / fade; o[i] = v * a; } return [o]; } },
  { id: 'noise', name: 'Noise', tip: 'Hiss (white), rain (pink) or rumble (brown)', params: [{ id: 'kind', label: 'Kind', value: 'pink', options: [['white', 'White (hiss)'], ['pink', 'Pink (rain)'], ['brown', 'Brown (rumble)']] }, { id: 'vol', label: 'Volume', min: -48, max: 0, step: 1, value: -18, unit: 'dB' }, { id: 'len', label: 'Length', min: 0.1, max: 60, step: 0.1, value: 3, unit: 's' }],
    make: (sr, len, p) => {
      const n = Math.round(len * sr), o = new Float32Array(n);
      let b0 = 0, b1 = 0, b2 = 0, br = 0;
      for (let i = 0; i < n; i++) {
        const w = Math.random() * 2 - 1;
        if (p.kind === 'white') o[i] = w * 0.5;
        else if (p.kind === 'brown') { br = (br + 0.02 * w) / 1.02; o[i] = br * 3; }
        else { b0 = 0.99765 * b0 + w * 0.099046; b1 = 0.963 * b1 + w * 0.2965164; b2 = 0.57 * b2 + w * 1.0526913; o[i] = (b0 + b1 + b2 + w * 0.1848) * 0.11; }
      }
      return [toPeak([o], db(p.vol))[0]];
    } },
];
