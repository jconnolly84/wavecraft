// Playing, mixing and recording, using the browser's own audio engine (Web Audio).

import { audioBuffer, getAsset } from './assets';
import { Project, Track, clipEnd, trackGain } from './model';

type Built = { nodes: AudioScheduledSourceNode[]; tg: GainNode; pan: StereoPannerNode; env: boolean };

/** Connect one track (from timeline time `from`, starting at context time `when`) into `out`. */
function buildTrack(ctx: BaseAudioContext, t: Track, from: number, when: number, until: number, out: AudioNode, gainOverride?: number): Built {
  const nodes: AudioScheduledSourceNode[] = [];
  const tg = ctx.createGain();
  const g = gainOverride ?? trackGain(t);
  tg.gain.value = g;
  if (t.env?.length && g > 0) scheduleEnvelope(tg.gain, t.env.map(p => ({ t: p.t, g: p.g * g })), from, when);
  const pan = ctx.createStereoPanner();
  pan.pan.value = t.pan || 0;
  tg.connect(pan).connect(out);
  for (const c of t.clips) {
    const end = Math.min(clipEnd(c), until);
    if (end <= from || c.start >= until) continue;
    const a = getAsset(c.asset);
    if (!a) continue;
    const src = ctx.createBufferSource();
    src.buffer = audioBuffer(ctx, a);
    const cg = ctx.createGain();
    const pts: { t: number; g: number }[] = [];
    if (c.fadeIn > 0) pts.push({ t: c.start, g: 0 }, { t: c.start + c.fadeIn, g: c.gain });
    else pts.push({ t: c.start, g: c.gain });
    if (c.fadeOut > 0) pts.push({ t: clipEnd(c) - c.fadeOut, g: c.gain }, { t: clipEnd(c), g: 0 });
    cg.gain.value = c.gain;
    scheduleEnvelope(cg.gain, pts, from, when);
    src.connect(cg).connect(tg);
    const skip = Math.max(0, from - c.start);
    const at = when + Math.max(0, c.start - from);
    src.start(at, c.offset + skip, Math.max(0, end - c.start - skip));
    nodes.push(src);
  }
  return { nodes, tg, pan, env: !!t.env?.length };
}

/** Linear volume changes between points (timeline seconds), scheduled from timeline `from` at context `when`. */
function scheduleEnvelope(p: AudioParam, pts: { t: number; g: number }[], from: number, when: number) {
  if (!pts.length) return;
  pts = [...pts].sort((a, b) => a.t - b.t);
  const valueAt = (t: number) => {
    if (t <= pts[0].t) return pts[0].g;
    for (let i = 1; i < pts.length; i++) if (t <= pts[i].t) { const a = pts[i - 1], b = pts[i]; return b.t === a.t ? b.g : a.g + ((b.g - a.g) * (t - a.t)) / (b.t - a.t); }
    return pts[pts.length - 1].g;
  };
  p.setValueAtTime(valueAt(from), when);
  for (const q of pts) if (q.t > from) p.linearRampToValueAtTime(q.g, when + (q.t - from));
}

export class Engine {
  ctx: AudioContext;
  master: GainNode;
  analyser: AnalyserNode;
  playing = false;
  private nodes: AudioScheduledSourceNode[] = [];
  private startCtx = 0;
  private startPos = 0;
  private endPos = Infinity;
  loop: { a: number; b: number } | null = null;
  onEnded: () => void = () => {};
  private timer = 0;
  private buf = new Float32Array(2048);

  constructor() {
    this.ctx = new AudioContext({ latencyHint: 'interactive' });
    this.master = this.ctx.createGain();
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.master.connect(this.analyser).connect(this.ctx.destination);
  }
  get sr() { return this.ctx.sampleRate; }
  async resume() { if (this.ctx.state !== 'running') await this.ctx.resume(); }

  /** Play the project from timeline time `from` (to `to`, or the end). Returns the context time it starts. */
  async play(p: Project, from: number, to = Infinity, startAt?: number): Promise<number> {
    await this.resume();
    this.stop(false);
    const anySolo = p.tracks.some(t => t.solo);
    let end = 0;
    for (const t of p.tracks) for (const c of t.clips) end = Math.max(end, clipEnd(c));
    this.endPos = Math.min(to, end);
    const when = startAt ?? this.ctx.currentTime + 0.06;
    this.live.clear();
    for (const t of p.tracks) {
      const g = anySolo && !t.solo ? 0 : undefined;
      const b = buildTrack(this.ctx, t, from, when, this.endPos, this.master, g);
      this.nodes.push(...b.nodes);
      this.live.set(t.id, b);
    }
    this.startCtx = when; this.startPos = from; this.playing = true;
    clearInterval(this.timer);
    this.timer = window.setInterval(() => {
      if (!this.playing) return;
      if (this.loop && this.position() >= this.loop.b) { void this.play(p, this.loop.a, this.loop.b); return; }
      if (!this.recording && this.position() >= this.endPos + 0.05) { this.stop(); this.onEnded(); }
    }, 30);
    return when;
  }
  recording = false;
  private live = new Map<string, Built>();
  /** Volume, mute, solo and pan changes heard straight away while playing. */
  setMix(p: Project) {
    const anySolo = p.tracks.some(t => t.solo), now = this.ctx.currentTime;
    for (const t of p.tracks) {
      const b = this.live.get(t.id); if (!b) continue;
      b.pan.pan.setTargetAtTime(t.pan || 0, now, 0.02);
      if (!b.env) b.tg.gain.setTargetAtTime(anySolo && !t.solo ? 0 : trackGain(t), now, 0.02);
    }
  }
  stop(clear = true) {
    for (const n of this.nodes) { try { n.stop(); } catch { /* already stopped */ } try { n.disconnect(); } catch { /* ignore */ } }
    this.nodes = [];
    this.playing = false;
    if (clear) clearInterval(this.timer);
  }
  /** Where the playhead is now (timeline seconds). */
  position() { return this.playing ? this.startPos + Math.max(0, this.ctx.currentTime - this.startCtx) : this.startPos; }
  set pos(t: number) { this.startPos = t; }

  /** Loudest sample level right now, 0..1 (for the meter). */
  level(an: AnalyserNode = this.analyser) {
    an.getFloatTimeDomainData(this.buf);
    let m = 0;
    for (let i = 0; i < this.buf.length; i++) { const v = Math.abs(this.buf[i]); if (v > m) m = v; }
    return m;
  }

  /** Play some sound on its own (effect preview). */
  private previewNode: AudioBufferSourceNode | null = null;
  async preview(ch: Float32Array[], sr: number, onEnd?: () => void) {
    await this.resume();
    this.stopPreview();
    const b = this.ctx.createBuffer(ch.length, Math.max(1, ch[0].length), sr);
    ch.forEach((c, i) => b.copyToChannel(c as Float32Array<ArrayBuffer>, i));
    const s = this.ctx.createBufferSource();
    s.buffer = b; s.connect(this.master); s.start();
    s.onended = () => { if (this.previewNode === s) { this.previewNode = null; onEnd?.(); } };
    this.previewNode = s;
  }
  stopPreview() { if (this.previewNode) { const n = this.previewNode; this.previewNode = null; try { n.stop(); } catch { /* ignore */ } } }
}

/** Mix the project (or part of it) into stereo audio, faster than real time. */
export async function render(p: Project, a: number, b: number, sr: number, onlyTracks?: string[]): Promise<Float32Array[]> {
  const len = Math.max(1, Math.ceil((b - a) * sr));
  const ctx = new OfflineAudioContext(2, len, sr);
  const anySolo = p.tracks.some(t => t.solo);
  for (const t of p.tracks) {
    if (onlyTracks && !onlyTracks.includes(t.id)) continue;
    const g = !onlyTracks && anySolo && !t.solo ? 0 : undefined;
    buildTrack(ctx, t, a, 0, b, ctx.destination, g);
  }
  const out = await ctx.startRendering();
  return [out.getChannelData(0).slice(), out.getChannelData(1).slice()];
}

// ---- recording ---------------------------------------------------------------------------------
const WORKLET = `
class Rec extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(2048); this.n = 0; this.t = 0; this.on = true;
    this.port.onmessage = e => { if (e.data === 'stop') { this.flush(); this.on = false; } }; }
  flush() { if (this.n) { this.port.postMessage({ t: this.t, d: this.buf.slice(0, this.n) }); this.n = 0; } }
  process(inputs) {
    const inp = inputs[0];
    if (!this.on) return false;
    if (inp && inp.length) {
      const len = inp[0].length;
      if (this.n === 0) this.t = currentTime;
      for (let i = 0; i < len; i++) {
        let v = 0; for (let c = 0; c < inp.length; c++) v += inp[c][i];
        this.buf[this.n++] = v / inp.length;
        if (this.n === this.buf.length) { this.port.postMessage({ t: this.t, d: this.buf.slice() }); this.n = 0; this.t = currentTime + (i + 1) / sampleRate; }
      }
    }
    return true;
  }
}
registerProcessor('wc-rec', Rec);`;

export type MicSettings = { deviceId: string; noise: boolean; countIn: boolean; correctionMs: number };
export const MIC_DEFAULTS: MicSettings = { deviceId: '', noise: true, countIn: true, correctionMs: 0 };

export class Recorder {
  stream: MediaStream | null = null;
  source: MediaStreamAudioSourceNode | null = null;
  analyser: AnalyserNode | null = null;
  private node: AudioWorkletNode | null = null;
  private loaded = false;
  private chunks: { t: number; d: Float32Array }[] = [];
  onChunk: (d: Float32Array) => void = () => {};
  private key = '';
  constructor(private eng: Engine) {}

  /** Ask for the microphone (or reuse it). Throws browser errors (NotAllowedError etc.). */
  async open(s: MicSettings) {
    const key = `${s.deviceId}|${s.noise}`;
    if (this.stream && this.key === key && this.stream.getAudioTracks()[0]?.readyState === 'live') return;
    this.close();
    await this.eng.resume();
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { deviceId: s.deviceId ? { exact: s.deviceId } : undefined, echoCancellation: false, noiseSuppression: s.noise, autoGainControl: false, channelCount: { ideal: 1 } },
    });
    this.key = key;
    const ctx = this.eng.ctx;
    this.source = ctx.createMediaStreamSource(this.stream);
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.source.connect(this.analyser);
  }
  close() {
    this.stream?.getTracks().forEach(t => t.stop());
    try { this.source?.disconnect(); } catch { /* ignore */ }
    this.stream = null; this.source = null; this.analyser = null;
  }
  get deviceLabel() { return this.stream?.getAudioTracks()[0]?.label || ''; }
  /** Delay between a sound reaching the microphone and arriving here, plus the speaker delay. */
  latency(s: MicSettings) {
    const inLat = (this.stream?.getAudioTracks()[0]?.getSettings() as any)?.latency ?? 0.01;
    const ctx = this.eng.ctx as any;
    return (inLat || 0) + (ctx.outputLatency || 0) + (ctx.baseLatency || 0) + s.correctionMs / 1000;
  }

  async start() {
    const ctx = this.eng.ctx;
    if (!this.loaded) {
      const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
      await ctx.audioWorklet.addModule(url);
      this.loaded = true;
    }
    this.chunks = [];
    this.node = new AudioWorkletNode(ctx, 'wc-rec', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
    this.node.port.onmessage = e => { this.chunks.push(e.data); this.onChunk(e.data.d); };
    const mute = ctx.createGain(); mute.gain.value = 0;
    this.source!.connect(this.node).connect(mute).connect(ctx.destination);
  }

  /** Stop and return the recording, keeping only the sound from context time `from` onwards. */
  async stop(from: number): Promise<{ data: Float32Array; t: number }> {
    const node = this.node;
    if (!node) return { data: new Float32Array(0), t: from };
    node.port.postMessage('stop');
    await new Promise(r => setTimeout(r, 120));
    try { this.source?.disconnect(node); node.disconnect(); } catch { /* ignore */ }
    this.node = null;
    const sr = this.eng.ctx.sampleRate;
    let total = 0;
    for (const c of this.chunks) total += c.d.length;
    const out = new Float32Array(total);
    let o = 0;
    for (const c of this.chunks) { out.set(c.d, o); o += c.d.length; }
    const t0 = this.chunks[0]?.t ?? from;
    const skip = Math.min(out.length, Math.max(0, Math.round((from - t0) * sr)));
    // t = context time of the first sample kept.
    return { data: out.slice(skip), t: Math.max(from, t0) };
  }
}
